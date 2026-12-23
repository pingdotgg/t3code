import { readAloudController } from "../../speech/readAloud";
import { setReadAloudRevealer } from "../../speech/readAloudHighlight";
import { readAloudSourceAt } from "../../speech/readAloudHighlight";
import { toastReadAloudError } from "./ReadAloudButton";
import { T, useGT, useMessages, Var } from "gt-react";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import type { ThreadRunSummary } from "@t3tools/client-runtime/state/models";
import {
  historyGapSeamsByRow,
  INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE,
  threadErrorText,
  transitionThreadHistoryAutoLoad,
  type ThreadHistoryAutoLoadBoundary,
  type ThreadHistoryAutoLoadGap,
  type ThreadHistoryAutoLoadState,
  type ThreadHistoryAutoLoadViewport,
  type ThreadHistoryGapSeam,
} from "@t3tools/client-runtime/state/threads";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import type { ToolCallDiffTarget } from "../../diffPanelStore";
import { useLayoutPane, useLayoutPaneFocusedRef } from "../../layout/layoutPaneContext";
import { subscribeDocumentReturn } from "../../lib/documentActivity";
import { AudioPreviewUnmountContext } from "../files/AudioPreview";
import { WORKING_BAR_CLASS_NAME, WorkFoldToggle, WorkingBarChip } from "./TimelineRowParts";
import { ReadableErrorBody } from "./ReadableErrorBody";
import { parseReadableError } from "@t3tools/client-runtime/work-log/presentation";
import {
  AssistantMetaTimelineRow,
  AssistantTimelineRow,
  HtmlRenderTimelineRow,
  McpAppTimelineRow,
  ProposedPlanTimelineRow,
  SentMessageTimelineRow,
} from "./TimelineAssistantRows";
import {
  TimelineApprovalCtx,
  type TimelineApprovalState,
  type TimelinePendingRequest,
  type TimelineRow,
  TimelineRowActivityCtx,
  type TimelineRowActivityState,
  TimelineRowCtx,
  TimelineWakeUpsRailCtx,
  TimelineWakeUpsRailInteractionCtx,
  type TimelineRowSharedState,
  type TimelineUsageLimit,
  type WorkGroupViewState,
} from "./timelineRowContext";
import {
  BackgroundActivityTimelineRow,
  LiveWorkEntryTimelineRow,
  ThinkingTimelineRow,
  WorkGroupSection,
  WorkGroupToggleTimelineRow,
  WorkingTimelineRow,
} from "./TimelineWorkGroupRows";
import { ViewedImagesTimelineRow } from "./TimelineWorkEntryRow";
import {
  useIncrementalTimelineRows,
  useStableHandoffRuns,
  useStableRows,
  useTimelineSlashCommandCatalog,
} from "./useTimelineRows";
import { startTimelinePositionRestore } from "./useTimelinePositionRestore";
import { UserMessageRow } from "./TimelineUserMessageRow";
import { useThreadFindPositionReader } from "./useThreadFindPositionReader";
import { V2EventTimelineRow } from "./TimelineV2EventRow";
import { TimelineMinimap } from "./TimelineMinimap";
import { ThreadFindTimelineContext } from "./ThreadFindProvider";
import { MarkdownFindContext } from "./markdownFindContext";
import { ChatCanvasTimelineContext, useRegisterChatCanvasTimeline } from "./ChatCanvasContext";
import { WorkLogBlock } from "./WorkLog";
import { TimelineChildApprovalCard } from "./ChildThreadApprovals";
import { TimelinePendingApprovalRow } from "./TimelinePendingApprovalRow";
import {
  type WorktreeSetupSnapshot,
  type AssistantCitation,
  type EnvironmentId,
  type MessageId,
  type OrchestrationV2TurnItem,
  type ProviderApprovalDecision,
  type RunAttemptId,
  type RuntimeRequestId,
  type ServerProviderSkill,
  type RunId,
  ThreadId,
} from "@t3tools/contracts";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import { deriveTimelineMinimapItems } from "./timelineMinimapItems";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { resolveWorkGroupScrollAnchor } from "@t3tools/client-runtime/work-log/scroll-anchor";
import { type WorkflowOpening } from "@t3tools/client-runtime/state/subagentRuntime";
import { observeResize } from "~/lib/observeResize";
import { preserveReadingPosition } from "~/lib/preserveReadingPosition";
import { useStableCallback } from "~/hooks/useStableCallback";
import { resolveChatListAnchoredEndSpace } from "@t3tools/shared/chatList";
import {
  memo,
  use,
  useContext,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import {
  LegendList,
  type LegendListRef,
  type MaintainScrollAtEndOptions,
} from "@legendapp/list/react";
import { type PendingApproval, type TimelineEntry } from "../../session-logic";
import { type CodexArtifactTemplate } from "@t3tools/shared/codexArtifactTemplates";

const EMPTY_PENDING_APPROVALS: ReadonlyArray<PendingApproval> = [];
const EMPTY_PENDING_APPROVAL_REQUEST_IDS: ReadonlySet<RuntimeRequestId> = new Set();
const EMPTY_PENDING_APPROVALS_BY_ID: ReadonlyMap<RuntimeRequestId, PendingApproval> = new Map();
const EMPTY_CHILD_THREAD_APPROVALS: ReadonlyArray<ChildThreadApproval> = [];
const EMPTY_RESPONDING_REQUEST_IDS: TimelineApprovalState["respondingRequestIds"] = [];
const EMPTY_RESOLVED_APPROVAL_DECISIONS: ReadonlyMap<RuntimeRequestId, ProviderApprovalDecision> =
  new Map();
const EMPTY_CHILD_APPROVALS_BY_THREAD_KEY: ReadonlyMap<
  string,
  ReadonlyArray<ChildThreadApproval>
> = new Map();
const EMPTY_CHILD_APPROVAL_THREAD_IDS: ReadonlySet<ThreadId> = new Set();
import { type ChatFileAttachment, type TurnDiffSummary } from "../../types";
import { describeWake, wakeText } from "@t3tools/client-runtime/work-log/wake";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  BellIcon,
  BotIcon,
  Minimize2Icon,
  CircleAlertIcon,
  Clock3Icon,
  MessageSquareIcon,
} from "lucide-react";
import type { HandoffEndpoints, HandoffTimelineRun } from "@t3tools/client-runtime/handoff";
import { Skeleton } from "../ui/skeleton";
import { ExpandedImagePreview } from "./ExpandedImagePreview";
import {
  CHAT_TIMELINE_ANCHOR_OFFSET,
  readTimelineTopInset,
  readTimelinePosition,
  type RememberedTimelinePosition,
  rememberTimelinePosition,
} from "./timelineScrollAnchoring";
import { AssistantSelectionToolbar } from "./AssistantSelectionToolbar";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import type { ShortcutMatchContext } from "~/keybindings";
import { type AssistantCitationRequest } from "./AssistantCitationSource";
import { useAssistantCitationTarget } from "./useAssistantCitationTarget";
import { resolveCitationPhase, type CitedHistory } from "./citationProcedure";
import {
  resolveTimelineIsAtEnd,
  resolveTimelineMinimapHasPersistentGutter,
  resolveTimelineMinimapCurrentIndex,
  isTimelineMinimapTurnVisible,
  resolveTimelineMinimapVisibleRange,
  resolveTimelineMinimapHitStrip,
  TIMELINE_MINIMAP_TARGET_OFFSET,
  timelineTurnFoldRunIdsByEntryId,
  timelineRowHistoryEndOrdinal,
  liveAnswerPreview,
  type MessagesTimelineRow,
  type TimelineLatestRun,
  turnFoldStartsOpen,
  withRunGroupsOpen,
  withTurnFoldOpen,
  liveRunlessTurnFoldRunId,
  wakeUpsRailKey,
  wakeUpsRailRows,
} from "./MessagesTimeline.logic";
import { type ThreadFindMatch } from "./threadFind";
import { useThreadFindNavigation } from "./useThreadFindNavigation";
import { TooltipProvider, TooltipScrollDismissArea } from "../ui/tooltip";
import { WorktreeSetupRows } from "./WorktreeSetupCard";
import { useOpenPrLink } from "~/lib/openPullRequestLink";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";
import { type TimestampFormat } from "@t3tools/contracts/settings";
import { TimelineSystemDivider } from "./TimelineSystemDivider";
import { SideChatContextLine } from "./SideChatContextLine";
import { forwardWheelToTimeline } from "./timelineMinimapWheel";
import { McpServerIconsProvider } from "./McpServerIconsContext";
import {
  attachTimelineViewport,
  nextListOpening,
  type TimelineListOpening,
  type TimelineViewport,
} from "./timelineViewport";
import { ThreadActivityAnnouncer } from "./ThreadActivityAnnouncer";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { DiffStatBlocks } from "./DiffStatLabel";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { useClientSettings } from "../../hooks/useSettings";
import { useAtomValue } from "@effect/atom-react";
import { serverEnvironment } from "../../state/server";

const NOOP_USE_ARTIFACT_TEMPLATE = () => {};
const NOOP_OPEN_ATTACHMENT = (_attachment: ChatFileAttachment) => {};

function timelineListStateFor(identity: string): {
  readonly identity: string;
  readonly rememberedPosition: RememberedTimelinePosition | undefined;
  readonly workGroupViewState: WorkGroupViewState;
} {
  const rememberedPosition = readTimelinePosition(identity);
  return {
    identity,
    rememberedPosition,
    workGroupViewState: rememberedPosition?.disclosures?.workGroupState ?? {
      scrollPositions: new Map(),
      expandedEntries: new Set(),
    },
  };
}

const TIMELINE_LIST_HEADER = <div className="h-3 sm:h-4" />;
// Room for a pane header the viewport reaches under (--timeline-top-inset).
const TIMELINE_TOP_INSET = <div className="h-[var(--timeline-top-inset,0px)]" />;

const TIMELINE_LIST_FADE_HEADER = (
  <div className="h-[var(--workspace-titlebar-scroll-fade-height)]" />
);
function TimelineListFooter({
  composerInset,
  onGrow,
  status,
  children,
}: {
  readonly composerInset: number;
  readonly onGrow: (() => void) | undefined;
  readonly status: ReactNode;
  readonly children?: ReactNode;
}) {
  const contentRef = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports growth of the footer's content, which the list does not follow
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content || !onGrow) return;
    let height = content.offsetHeight;
    return observeResize(content, () => {
      const next = content.offsetHeight;
      if (next > height) onGrow();
      height = next;
    });
  }, [onGrow]);
  return (
    <div>
      <div ref={contentRef}>{children}</div>
      {status}
      <div aria-hidden style={{ height: composerInset }} />
      <div aria-hidden className="h-3 sm:h-4" />
    </div>
  );
}

const EMPTY_TIMELINE_SKILLS: ReadonlyArray<ServerProviderSkill> = [];
const TIMELINE_MAINTAIN_SCROLL_AT_END = {
  animated: false,
  on: {
    dataChange: true,
    footerLayout: false,
    itemLayout: true,
    layout: true,
  },
} as const satisfies MaintainScrollAtEndOptions;
const EMPTY_RUN_IDS: ReadonlySet<RunId> = new Set();
const EMPTY_TIMELINE_ENTRIES: ReadonlyArray<TimelineEntry> = [];
const TIMELINE_MAINTAIN_SCROLL_AT_END_SMOOTH = {
  ...TIMELINE_MAINTAIN_SCROLL_AT_END,
  animated: true,
} as const satisfies MaintainScrollAtEndOptions;

const CITED_HISTORY_LOADING: CitedHistory = { _tag: "loading" };

export interface MessagesTimelineHistoryControls {
  readonly hasMoreHistory: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  readonly onLoadEarlier: (throughEntryId?: string, runId?: RunId | null) => void;
  readonly gaps?: ReadonlyArray<ThreadHistoryGapSeam>;
  readonly onLoadGap?: (seamItemId: string) => Promise<unknown>;
}

interface MessagesTimelineProps {
  pendingApprovals?: ReadonlyArray<PendingApproval>;
  childThreadApprovals?: ReadonlyArray<ChildThreadApproval>;
  heldApprovalRequestIds?: ReadonlySet<string> | undefined;
  respondingRequestIds?: TimelineApprovalState["respondingRequestIds"];
  resolvedApprovalDecisions?: ReadonlyMap<RuntimeRequestId, ProviderApprovalDecision>;
  canOperateThread?: boolean;
  onRespondToApproval?: TimelineApprovalState["onRespondToApproval"];
  onApprovalAnswered?: (() => void) | null;
  citationRequest?: AssistantCitationRequest | null;
  citationHistory?: CitedHistory;
  onCiteAssistantText?: (
    citation: AssistantCitation,
    sourceAnchor: AssistantCitationSourceAnchor,
  ) => boolean;
  getShortcutContext?: (target?: EventTarget | null) => ShortcutMatchContext;
  onAskAssistantTextInSideChat?: (citation: AssistantCitation) => boolean;
  onReplyToResponse?: TimelineRowSharedState["onReplyToResponse"];
  isWorking: boolean;
  /** The thread is catching up from a cached copy, whose working state may be stale. */
  syncing?: boolean;
  runlessWorkActive?: boolean;
  activeTurnStartedAt?: string | null;
  /** Replaces "Thinking" while the active run's provider has not started a turn. */
  providerStartingLabel?: string | null;
  providerStarting?: NonNullable<ThreadRunSummary["providerStarting"]> | null;
  worktreeSetup?: WorktreeSetupSnapshot | null;
  onCancelWorktreeSetup?: () => void;
  retryableWorkspacePreparationRunIds?: ReadonlySet<RunId>;
  onRetryWorkspacePreparation?: (runId: RunId) => void;
  onWorktreeSetupWorkLocally?: () => void;
  onOpenWorktreeSetupTerminal?: (terminalId: string) => void;
  isPreparingWorktree?: boolean;
  isCompacting?: boolean;
  awaitingUser?: "approval" | "input" | null;
  /** Which request is waiting, so a second one of the same kind is announced too. */
  awaitingRequestId?: string | null;
  pendingRequest?: TimelinePendingRequest | null;
  usageLimit?: TimelineUsageLimit | null;
  /** The composer banner's error; a failed fold does not repeat it. */
  threadErrorMessage?: string | null;
  /** Takes the user to a pending question in the composer. */
  onFocusComposer?: () => void;

  footer?: ReactNode;
  /** A transient line drawn in the gap after everything else, taking no height. */
  footerStatus?: ReactNode;

  listRef: React.RefObject<LegendListRef | null>;
  timelineEntries: ReadonlyArray<TimelineEntry>;
  latestRun: TimelineLatestRun | null;
  usageLimitRunId?: RunId | null;
  /** The run the screen reader announcer follows; see announcedRun. */
  announcedRun?: { readonly runId: RunId; readonly status: TimelineLatestRun["status"] } | null;
  /** See isDetailBehindShell. */
  detailBehindShell?: boolean;
  runningRunId?: RunId | null;
  turnDiffSummaries: ReadonlyArray<TurnDiffSummary>;
  routeThreadKey: string;
  displayThreadKey?: string;
  /** Off where another region already speaks the thread's status, like a subagent's bar. */
  announceTurnStatus?: boolean;
  onOpenToolDiff?: (target: ToolCallDiffTarget) => void;
  onOpenThread: (
    threadId: OrchestrationV2TurnItem["threadId"],
    environmentId?: EnvironmentId,
    /** How the click asked to open a subagent or side chat; a plain click when absent. */
    intent?: SideThreadOpenIntent,
  ) => void;
  renderHtmlRender?: TimelineRowSharedState["renderHtmlRender"];
  turnItemSource?: TimelineRowSharedState["turnItemSource"];
  /**
   * The thread this one is a subagent or side chat of; `open` is absent when it cannot be
   * opened from here.
   */
  parentThreadLink?: {
    readonly title: string;
    /** A side chat's inherited rows collapse into this link. */
    readonly sideChat?: boolean;
    readonly handoff?: HandoffEndpoints;
    /** Where it runs, when that is another environment. */
    readonly environmentLabel?: string;
    /** What this thread is to it, when not its subagent or side chat: `Step of`, say. */
    readonly relation?: { readonly label: string; readonly actionLabel: string };
    readonly open?: () => void;
  } | null;
  workflowOpening?: WorkflowOpening | null;
  onForkFromRun?: (input: {
    readonly sourceThreadId: ThreadId;
    readonly runId: RunId;
  }) => Promise<void>;
  supportsConversationRollback: boolean;
  threadStartCheckpointAvailable?: boolean;
  availableRevertTurnCounts?: ReadonlyMap<RunId | null, number> | undefined;
  onRevertToTurnCount: (targetTurnCount: number, messageId: MessageId) => void;
  onUseArtifactTemplate?: (template: CodexArtifactTemplate) => void;
  onSendAppMessage?: (text: string) => Promise<void>;
  onRunShellCommand?: (command: string) => void;
  isRevertingCheckpoint: boolean;
  onImageExpand: (preview: ExpandedImagePreview) => void;
  onFileOpen?: (attachment: ChatFileAttachment) => void;
  onFileDownload?: (attachment: ChatFileAttachment) => void;
  activeThreadEnvironmentId: EnvironmentId;
  markdownCwd: string | undefined;
  resolvedTheme: "light" | "dark";
  timestampFormat: TimestampFormat;
  workspaceRoot: string | undefined;
  skills?: ReadonlyArray<ServerProviderSkill>;
  /** The provider's slash commands. With `skills`, they decide which prompts are commands. */
  slashCommands?: ReadonlyArray<{ readonly name: string }>;
  runs: ReadonlyArray<HandoffTimelineRun>;
  anchorMessageId: MessageId | null;
  onAnchorReady: (messageId: MessageId, anchorKey: string) => void;
  onAnchorSizeChanged: (messageId: MessageId, size: number) => void;
  contentInsetEndAdjustment: number;
  onIsAtEndChange: (isAtEnd: boolean) => void;
  /** Disable while reading history to prevent LegendList re-pinning near the bottom. */
  liveFollowEnabled: boolean;
  /** Receives the list's viewport when it mounts; the returned cleanup runs when it goes away. */
  onViewportAttach?: (viewport: TimelineViewport) => () => void;
  /** The footer's content grew, such as a new queued turn or status line. */
  onFooterGrow?: () => void;
  findOpen?: boolean;
  hideEmptyPlaceholder?: boolean;
  /** Composer space to center the empty state against; held steady through collapse. */
  emptyPlaceholderInset: number;
  topFadeEnabled?: boolean;
  historyControls?: MessagesTimelineHistoryControls | undefined;
  findExpanded?: boolean;
  findQuery?: string;
  activeFindMatch?: ThreadFindMatch | null;
  findNavigationId?: number;
}

export function MessagesTimeline(props: MessagesTimelineProps) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Speech follows the displayed thread rather than the lifetime of virtualized message rows.
  useEffect(
    () => () => {
      if (readAloudController.getSnapshot().id?.startsWith(`${props.routeThreadKey}:`))
        readAloudController.stop();
    },
    [props.routeThreadKey],
  );
  const find = useContext(ThreadFindTimelineContext);
  const findOpen = find?.findOpen ?? props.findOpen;
  return (
    <McpServerIconsProvider environmentId={props.activeThreadEnvironmentId}>
      <ConversationTimeline
        {...props}
        {...find}
        liveFollowEnabled={!findOpen && props.liveFollowEnabled}
      />
    </McpServerIconsProvider>
  );
}

const ConversationTimeline = memo(function ConversationTimeline({
  pendingApprovals = EMPTY_PENDING_APPROVALS,
  childThreadApprovals = EMPTY_CHILD_THREAD_APPROVALS,
  heldApprovalRequestIds,
  respondingRequestIds = EMPTY_RESPONDING_REQUEST_IDS,
  resolvedApprovalDecisions = EMPTY_RESOLVED_APPROVAL_DECISIONS,
  canOperateThread = false,
  onRespondToApproval,
  onApprovalAnswered = null,
  citationRequest = null,
  citationHistory = CITED_HISTORY_LOADING,
  onCiteAssistantText,
  getShortcutContext,
  onAskAssistantTextInSideChat,
  onReplyToResponse,
  isWorking,
  syncing = false,
  runlessWorkActive = false,
  activeTurnStartedAt = null,
  providerStartingLabel = null,
  providerStarting = null,
  worktreeSetup = null,
  footer = null,
  footerStatus = null,
  onCancelWorktreeSetup,
  retryableWorkspacePreparationRunIds = EMPTY_RUN_IDS,
  onRetryWorkspacePreparation,
  onWorktreeSetupWorkLocally,
  onOpenWorktreeSetupTerminal,
  isPreparingWorktree = false,
  isCompacting = false,
  awaitingUser = null,
  awaitingRequestId = null,
  pendingRequest: pendingRequestProp = null,
  usageLimit = null,
  threadErrorMessage = null,
  onFocusComposer,

  listRef,
  timelineEntries,
  findOpen = false,
  findExpanded = false,
  findQuery = "",
  activeFindMatch = null,
  findNavigationId = 0,
  latestRun,
  usageLimitRunId = null,
  announcedRun = null,
  detailBehindShell = false,
  runningRunId = null,
  turnDiffSummaries,
  routeThreadKey,
  displayThreadKey,
  announceTurnStatus = true,
  onOpenToolDiff,
  onOpenThread,
  renderHtmlRender,
  turnItemSource,
  parentThreadLink = null,
  workflowOpening = null,
  onForkFromRun,
  supportsConversationRollback,
  threadStartCheckpointAvailable = false,
  availableRevertTurnCounts,
  onRevertToTurnCount,
  onUseArtifactTemplate = NOOP_USE_ARTIFACT_TEMPLATE,
  onSendAppMessage,
  onRunShellCommand,
  isRevertingCheckpoint,
  onImageExpand,
  onFileOpen = NOOP_OPEN_ATTACHMENT,
  onFileDownload = NOOP_OPEN_ATTACHMENT,
  activeThreadEnvironmentId,
  markdownCwd,
  resolvedTheme,
  timestampFormat,
  workspaceRoot,
  skills = EMPTY_TIMELINE_SKILLS,
  slashCommands = EMPTY_TIMELINE_SLASH_COMMANDS,
  runs: runsProp,
  anchorMessageId,
  onAnchorReady,
  onAnchorSizeChanged,
  contentInsetEndAdjustment: composerInsetEnd,
  onIsAtEndChange,
  liveFollowEnabled,
  onViewportAttach,
  onFooterGrow,
  hideEmptyPlaceholder = false,
  emptyPlaceholderInset,
  topFadeEnabled = false,
  historyControls,
}: MessagesTimelineProps) {
  const windowsHost =
    useAtomValue(serverEnvironment.configValueAtom(activeThreadEnvironmentId))?.environment.platform
      .os === "windows";
  const gt = useGT();
  const layoutPaneFocusedRef = useLayoutPaneFocusedRef();
  const pendingRequest = pendingRequestProp?.blocking === false ? null : pendingRequestProp;
  const canvas = use(ChatCanvasTimelineContext);
  const previewEndInset = canvas?.previewEndInset;
  const contentInsetEndAdjustment =
    previewEndInset == null ? composerInsetEnd : Math.max(composerInsetEnd, previewEndInset);
  const listIdentityKey = displayThreadKey ?? routeThreadKey;
  // LegendList keys its WeakMap size cache by keyExtractor; a per-mount instance lets
  // unmounted timelines and their detached DOM be collected.
  const [keyExtractor] = useState(createTimelineKeyExtractor);
  // Snapshot restore positions on identity changes; ongoing scroll writes must not move them.
  // Find open at the opening is part of the snapshot: opening find later
  // announces its own navigation (threadFindStore's announceOpening).
  const [listState, setListState] = useState(() => ({
    ...timelineListStateFor(listIdentityKey),
    findOpenAtOpening: findOpen,
  }));
  const [expandedRunIds, setExpandedRunIds] = useState<ReadonlySet<RunId>>(
    () => listState.rememberedPosition?.disclosures?.runs ?? new Set(),
  );
  const [openHistoryRunId, setOpenHistoryRunId] = useState<RunId | null>(null);
  const [foldRevealBaseIds, setFoldRevealBaseIds] = useState<ReadonlySet<string> | null>(null);
  const [expandedWorkGroupIds, setExpandedWorkGroupIds] = useState<ReadonlySet<string>>(
    () => listState.rememberedPosition?.disclosures?.workGroups ?? new Set(),
  );
  const [expandedAttemptIds, setExpandedAttemptIds] = useState<ReadonlySet<RunAttemptId>>(
    () => listState.rememberedPosition?.disclosures?.attempts ?? new Set(),
  );
  // A list that opens on a thread with find open takes the opening step below,
  // so the restore runs and releases follow once for find.
  const [positionedThreadKey, setPositionedThreadKey] = useState<string | null>(() =>
    listState.rememberedPosition?.atEnd === false || findOpen ? null : listIdentityKey,
  );
  const restoringThreadPosition = positionedThreadKey !== listIdentityKey;
  const paneVisible = useLayoutPane().visible;
  const [drawnSizeEpoch, setDrawnSizeEpoch] = useState(0);
  const sizedWhileHiddenRef = useRef(false);
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const [settlingListIdentity, setSettlingListIdentity] = useState<string | null>(listIdentityKey);
  const [playingAudioRows, setPlayingAudioRows] = useState<ReadonlyMap<HTMLAudioElement, string>>(
    () => new Map(),
  );
  const [fullscreenAppRowId, setFullscreenAppRowId] = useState<string | null>(null);
  let paintedExpandedRunIds = expandedRunIds;
  let paintedExpandedWorkGroupIds = expandedWorkGroupIds;
  let paintedExpandedAttemptIds = expandedAttemptIds;
  const identityChanged = listState.identity !== listIdentityKey;
  const { rememberedPosition, workGroupViewState } = identityChanged
    ? timelineListStateFor(listIdentityKey)
    : listState;
  if (identityChanged) {
    setPlayingAudioRows(new Map());
    setListState({
      identity: listIdentityKey,
      rememberedPosition,
      workGroupViewState,
      findOpenAtOpening: findOpen,
    });
    setPositionedThreadKey(null);
    setSettlingListIdentity(listIdentityKey);
    // A viewer pinned in another thread must not keep live follow off here,
    // nor when that thread comes back.
    setFullscreenAppRowId(null);
    setOpenHistoryRunId(null);
    setFoldRevealBaseIds(null);
    paintedExpandedRunIds = rememberedPosition?.disclosures?.runs ?? new Set();
    paintedExpandedWorkGroupIds = rememberedPosition?.disclosures?.workGroups ?? new Set();
    paintedExpandedAttemptIds = rememberedPosition?.disclosures?.attempts ?? new Set();
    setExpandedRunIds(paintedExpandedRunIds);
    setExpandedWorkGroupIds(paintedExpandedWorkGroupIds);
    setExpandedAttemptIds(paintedExpandedAttemptIds);
  }
  const citationThreadRef = parseScopedThreadKey(routeThreadKey);
  const openPullRequest = useOpenPrLink(citationThreadRef ?? undefined);
  const [minimapStripMap] = useState(() => new Map<string, HTMLSpanElement>());
  // The open history belongs to the prompt that opened it; sending closes it.
  const [workingHistoryKey, setWorkingHistoryKey] = useState<string | null>(null);
  const [workingHistoryMoving, setWorkingHistoryMoving] = useState(false);
  const [hoveredWakeUpsFoldId, setHoveredWakeUpsFoldId] = useState<string | null>(null);
  const normalizedFindQuery = findQuery.trim();
  const findActive = findExpanded;

  const preserveDisclosurePosition = (anchorKey: string, pauseLiveFollow = false) => {
    const list = listRef.current;
    if (!list || (!pauseLiveFollow && isWorking && list.getState().isFollowingEnd)) return;
    list.cancelScroll();
    list.anchorVisibleContent({ key: anchorKey });
  };

  const onToggleWorkingHistory = (key: string) => {
    // Either way the bar holds still: the history grows and shrinks below it.
    const list = listRef.current;
    if (list) {
      list.cancelScroll();
      if (workingHistoryKey !== key) list.anchorVisibleContent({ key: "working-indicator-row" });
    }
    setWorkingHistoryKey((current) => (current === key ? null : key));
  };
  const onToggleAttemptFold = (attemptId: RunAttemptId) => {
    preserveDisclosurePosition(`attempt-fold:${attemptId}`);
    setExpandedAttemptIds((existing) => {
      const next = new Set(existing);
      if (next.has(attemptId)) {
        next.delete(attemptId);
      } else {
        next.add(attemptId);
      }
      return next;
    });
  };
  const preferredToolCallVisibility = useClientSettings((settings) => settings.toolCallVisibility);
  const screenReaderAnnouncements = useClientSettings(
    (settings) => settings.screenReaderAnnouncements,
  );
  const toolCallVisibility =
    findActive && preferredToolCallVisibility === "zen" ? "hideAll" : preferredToolCallVisibility;
  const turnWorkFold = useClientSettings((settings) => settings.turnWorkFoldEnabled);
  const revealedMessageId = citationRequest?.citation.messageId ?? null;
  // Find the fold that hides the match: imported turns have no run id but still
  // fold under a synthetic key, so the match's own run id cannot open them.
  const findFoldRunIds = (() =>
    findActive
      ? timelineTurnFoldRunIdsByEntryId({
          timelineEntries,
          latestRun,
          runningRunId,
          isWorking,
          runlessWorkActive,
          toolCallVisibility,
          revealedMessageId,
          turnWorkFold,
        })
      : null)();
  const activeFindFold = activeFindMatch ? findFoldRunIds?.get(activeFindMatch.entryId) : undefined;
  const activeFindFoldRunId = activeFindFold?.runId;
  const activeFindFoldEnding = activeFindFold?.ending;
  const [expandedFindFold, setExpandedFindFold] = useState<typeof activeFindFold>();
  if (
    expandedFindFold?.runId !== activeFindFoldRunId ||
    expandedFindFold?.ending !== activeFindFoldEnding
  ) {
    setExpandedFindFold(activeFindFold);
    if (activeFindFold) {
      setExpandedRunIds((previous) => withTurnFoldOpen(previous, activeFindFold));
    }
  }
  const visibleExpandedRunIds = (() =>
    activeFindFoldRunId && activeFindFoldEnding
      ? withTurnFoldOpen(paintedExpandedRunIds, {
          runId: activeFindFoldRunId,
          ending: activeFindFoldEnding,
        })
      : paintedExpandedRunIds)();

  const activeFindAttemptId = activeFindMatch
    ? timelineEntries.find((entry) => entry.id === activeFindMatch.entryId)?.attempt?.id
    : undefined;
  const [expandedFindAttemptId, setExpandedFindAttemptId] = useState<RunAttemptId | undefined>();
  if (expandedFindAttemptId !== activeFindAttemptId) {
    setExpandedFindAttemptId(activeFindAttemptId);
    if (activeFindAttemptId) {
      setExpandedAttemptIds((previous) =>
        previous.has(activeFindAttemptId) ? previous : new Set(previous).add(activeFindAttemptId),
      );
    }
  }
  const visibleExpandedAttemptIds =
    activeFindAttemptId && !paintedExpandedAttemptIds.has(activeFindAttemptId)
      ? new Set(paintedExpandedAttemptIds).add(activeFindAttemptId)
      : paintedExpandedAttemptIds;

  const isVisiblePendingApproval = (approval: PendingApproval) =>
    !heldApprovalRequestIds?.has(approval.requestId);
  const pendingApprovalRequestIds =
    pendingApprovals.length === 0
      ? EMPTY_PENDING_APPROVAL_REQUEST_IDS
      : new Set(
          pendingApprovals.filter(isVisiblePendingApproval).map((approval) => approval.requestId),
        );
  const childApprovalThreadIds =
    childThreadApprovals.length === 0
      ? EMPTY_CHILD_APPROVAL_THREAD_IDS
      : new Set(childThreadApprovals.map((entry) => entry.thread.threadId));
  const slashCommandCatalog = useTimelineSlashCommandCatalog(slashCommands, skills);
  const rawRows = useIncrementalTimelineRows(`${listIdentityKey}\0${workspaceRoot ?? ""}`, {
    timelineEntries,
    pendingApprovalRequestIds,
    childApprovalThreadIds,
    latestRun,
    usageLimitRunId,
    runningRunId,
    expandedRunIds: visibleExpandedRunIds,
    expandedAttemptIds: visibleExpandedAttemptIds,
    expandedWorkGroupIds: paintedExpandedWorkGroupIds,
    isWorking,
    runlessWorkActive,
    activeTurnStartedAt,
    turnDiffSummaries,
    supportsConversationRollback,
    threadStartCheckpointAvailable,
    historyGaps: historyControls?.gaps?.length ? historyControls.gaps : undefined,
    availableRevertTurnCounts,
    worktreeSetup,
    toolCallVisibility,
    revealedMessageId,
    slashCommands: slashCommandCatalog,
    turnWorkFold,
  });
  // A find match or citation inside the running turn needs its rows, not the window that replaces them.
  const [windowlessCitationKey, setWindowlessCitationKey] = useState<string | null>(null);
  const windowlessCitation =
    citationRequest !== null && citationRequest.key === windowlessCitationKey;
  const activeFindEntryId = activeFindMatch?.entryId ?? null;
  const rows = useStableRows(rawRows, listIdentityKey, {
    timelineEntries,
    pendingApprovalRequestIds,
    childApprovalThreadIds,
    latestRun,
    runningRunId,
    expandedWorkGroupIds,
    hasPendingRequest: pendingRequest !== null,
    hasThreadError: threadErrorMessage !== null,
    isWorking,
    runlessWorkActive,
    toolCallVisibility,
    revealedMessageId,
    workingHistoryKey,
    windowlessCitation,
    activeFindEntryId,
    turnWorkFold,
    following: liveFollowEnabled,
  });
  const revealFoldRows = (opening: boolean) =>
    setFoldRevealBaseIds(
      opening && !prefersReducedMotion ? new Set(rows.map((row) => row.id)) : null,
    );
  const onToggleTurnFold = useStableCallback((runId: RunId) => {
    preserveDisclosurePosition(`turn-fold:${runId}`);
    revealFoldRows(
      rows.some((row) => row.kind === "turn-fold" && row.runId === runId && !row.expanded),
    );
    setExpandedRunIds((existing) => {
      const next = new Set(existing);
      if (next.has(runId)) {
        next.delete(runId);
      } else {
        next.add(runId);
      }
      return next;
    });
  });
  const onToggleWorkGroup = useStableCallback((groupId: string, anchorKey: string) => {
    preserveDisclosurePosition(anchorKey, true);
    revealFoldRows(!expandedWorkGroupIds.has(groupId));
    setExpandedWorkGroupIds((existing) => {
      const next = new Set(existing);
      if (next.has(groupId)) {
        next.delete(groupId);
      } else {
        next.add(groupId);
      }
      return next;
    });
  });
  const collapseWakeUpsFromRail = useStableCallback((foldId: string) => {
    if (!expandedWorkGroupIds.has(foldId)) return;
    const list = listRef.current;
    const inset = readTimelineTopInset(list?.getScrollableNode());
    const anchor = list?.anchorVisibleContent({ key: foldId, hold: false });
    onToggleWorkGroup(foldId, foldId);
    if (anchor && anchor.offset > -inset) {
      void list?.scrollToKey({
        key: foldId,
        animated: false,
        viewOffset: inset + CHAT_TIMELINE_ANCHOR_OFFSET,
      });
    }
  });
  const readAloudSettings = useClientSettings((settings) => settings.readAloud);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Lends the read-aloud player a way back to a reply that virtualization unmounted.
  useEffect(
    () =>
      setReadAloudRevealer((id) => {
        const index = rows.findIndex(
          (row) => row.kind === "message" && `${routeThreadKey}:${row.message.id}` === id,
        );
        if (index === -1) return false;
        void listRef.current?.scrollToIndex({
          index,
          animated: !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
          viewOffset: TIMELINE_MINIMAP_TARGET_OFFSET,
        });
        return true;
      }),
    [rows, routeThreadKey, listRef],
  );
  // Read aloud reads only finished replies, as the reply's own button does.
  const readableText = (messageId: string) => {
    const row = rows.find(
      (candidate) => candidate.kind === "message" && candidate.message.id === messageId,
    );
    return row?.kind === "message" &&
      row.message.role === "assistant" &&
      !row.message.streaming &&
      row.message.text.trim()
      ? row.message.text
      : null;
  };
  const readFromHere =
    readAloudSettings.provider === "off"
      ? undefined
      : {
          canRead: (messageId: string) => readableText(messageId) !== null,
          read: (messageId: string, node: Node, offset: number) => {
            const markdown = readableText(messageId);
            if (markdown === null) return;
            const id = `${routeThreadKey}:${messageId}`;
            const from = readAloudSourceAt(id, markdown, node, offset);
            void (
              from === null
                ? readAloudController.start(id, markdown, readAloudSettings)
                : readAloudController.start(id, markdown, readAloudSettings, from, true)
            ).then(() => toastReadAloudError(id, gt`Could not read aloud`));
          },
        };
  const workingHistoryOpen = rows.some(
    (row) => row.kind === "working" && row.window?.historyOpen === true,
  );
  if (rows.some((row) => row.kind === "working")) {
    const historyRunId = workingHistoryOpen
      ? ((runlessWorkActive ? liveRunlessTurnFoldRunId(timelineEntries) : null) ??
        latestRun?.runId ??
        null)
      : null;
    if (historyRunId !== openHistoryRunId) setOpenHistoryRunId(historyRunId);
  } else if (openHistoryRunId !== null) {
    const fold = rows.find((row) => row.kind === "turn-fold" && row.runId === openHistoryRunId);
    if (fold?.kind === "turn-fold") {
      setOpenHistoryRunId(null);
      setExpandedRunIds((existing) => withTurnFoldOpen(existing, fold));
    }
  }
  // Opens whatever hides a cited response. False when nothing does, so the citation stops waiting.
  const revealCitedEntry = (entryId: string, runId: RunId | null) => {
    const fold = timelineTurnFoldRunIdsByEntryId({
      timelineEntries,
      latestRun,
      runningRunId,
      isWorking,
      runlessWorkActive,
      toolCallVisibility,
      revealedMessageId,
      turnWorkFold,
    }).get(entryId);
    const runs = fold ? withTurnFoldOpen(expandedRunIds, fold) : expandedRunIds;
    const groups = runId
      ? withRunGroupsOpen(expandedWorkGroupIds, rows, runId)
      : expandedWorkGroupIds;
    const attemptId = timelineEntries.find((entry) => entry.id === entryId)?.attempt?.id;
    const attempts =
      attemptId && !expandedAttemptIds.has(attemptId)
        ? new Set(expandedAttemptIds).add(attemptId)
        : expandedAttemptIds;
    const windowed =
      citationRequest !== null &&
      rows.some(
        (row) => row.kind === "working" && row.window?.items.some((item) => item.id === entryId),
      );
    if (
      runs === expandedRunIds &&
      groups === expandedWorkGroupIds &&
      attempts === expandedAttemptIds &&
      !windowed
    ) {
      return false;
    }
    setExpandedRunIds(runs);
    setExpandedWorkGroupIds(groups);
    setExpandedAttemptIds(attempts);
    if (windowed) setWindowlessCitationKey(citationRequest.key);
    return true;
  };
  // Reveal nested folds before resolving the citation phase; later refolding stays manual.
  const [citationExpandedFor, setCitationExpandedFor] = useState<string | null>(null);
  if (!citationRequest && citationExpandedFor !== null) setCitationExpandedFor(null);
  const citedEntry =
    citationRequest &&
    citationExpandedFor !== citationRequest.key &&
    citationHistory._tag !== "failed"
      ? timelineEntries.find(
          (entry) =>
            (entry.kind === "message" &&
              entry.message.role === "assistant" &&
              entry.message.id === citationRequest.citation.messageId) ||
            ((entry.kind === "sent-message" || entry.kind === "proposed-plan") &&
              entry.id === citationRequest.citation.messageId),
        )
      : undefined;
  if (citationRequest && citedEntry) {
    const citedRunId =
      citedEntry.kind === "sent-message"
        ? citedEntry.runId
        : citedEntry.kind === "message"
          ? (citedEntry.message.runId ?? null)
          : citedEntry.kind === "proposed-plan"
            ? citedEntry.proposedPlan.runId
            : null;
    if (!revealCitedEntry(citedEntry.id, citedRunId)) {
      setCitationExpandedFor(citationRequest.key);
    }
  }
  // The next turn folds the previous one back, even if the user opened it. A
  // failed or limited fold starts open, so its key is the user's collapse.
  // Raw rows still hold folds that an update group collapsed away.
  const [observedLatestRun, setObservedLatestRun] = useState({
    identity: listIdentityKey,
    runId: latestRun?.runId,
  });
  if (
    observedLatestRun.identity !== listIdentityKey ||
    observedLatestRun.runId !== latestRun?.runId
  ) {
    setObservedLatestRun({ identity: listIdentityKey, runId: latestRun?.runId });
    const previousRunId = observedLatestRun.runId;
    if (
      observedLatestRun.identity === listIdentityKey &&
      latestRun &&
      previousRunId !== undefined &&
      latestRun.runId !== previousRunId &&
      !rawRows.some(
        (row) =>
          row.kind === "turn-fold" && row.runId === previousRunId && turnFoldStartsOpen(row.ending),
      )
    ) {
      setExpandedRunIds((existing) => {
        if (!existing.has(previousRunId)) return existing;
        const next = new Set(existing);
        next.delete(previousRunId);
        return next;
      });
    }
  }
  // A match inside a folded "Handled N updates" group opens the group.
  const activeFindRunId = activeFindMatch?.runId ?? null;
  const findGroupKey = `${activeFindRunId ?? ""}:${activeFindEntryId ?? ""}`;
  const [expandedFindGroupKey, setExpandedFindGroupKey] = useState<string | null>(null);
  if (expandedFindGroupKey !== findGroupKey) {
    setExpandedFindGroupKey(findGroupKey);
    if (activeFindRunId) {
      setExpandedWorkGroupIds((current) => withRunGroupsOpen(current, rows, activeFindRunId));
    }
  }
  const matchedApprovalRequestIds = new Set<string>();
  const matchedSubagentThreadKeys = new Set<string>();
  const pendingApprovalRowIds: string[] = [];
  if (pendingApprovalRequestIds.size > 0 || childThreadApprovals.length > 0) {
    const childApprovalKeys = new Set(
      childThreadApprovals.map((entry) => scopedThreadKey(entry.thread)),
    );
    for (const row of rows) {
      let matchedRow = false;
      if (pendingApprovalRequestIds.size > 0) {
        const entries =
          row.kind === "work" ? row.groupedEntries : row.kind === "work-live" ? [row.entry] : [];
        for (const entry of entries) {
          const item = entry.projectedItem?.item;
          if (item?.type === "approval_request") {
            matchedApprovalRequestIds.add(item.requestId);
            if (pendingApprovalRequestIds.has(item.requestId)) matchedRow = true;
          }
        }
      }
      if (
        childApprovalKeys.size > 0 &&
        row.kind === "event" &&
        row.projectedItem.item.type === "subagent"
      ) {
        for (const member of row.subagents ?? [row.projectedItem]) {
          if (member.item.type !== "subagent") continue;
          const childKey =
            member.item.remoteChild !== undefined
              ? scopedThreadKey(
                  scopeThreadRef(
                    member.item.remoteChild.environmentId,
                    member.item.remoteChild.threadId,
                  ),
                )
              : member.item.childThreadId !== null
                ? scopedThreadKey(
                    scopeThreadRef(activeThreadEnvironmentId, member.item.childThreadId),
                  )
                : null;
          if (childKey !== null && childApprovalKeys.has(childKey)) {
            matchedSubagentThreadKeys.add(childKey);
            matchedRow = true;
          }
        }
      }
      if (matchedRow) pendingApprovalRowIds.push(row.id);
    }
  }
  const unmatchedPendingApprovals = pendingApprovals.filter(
    (approval) =>
      isVisiblePendingApproval(approval) && !matchedApprovalRequestIds.has(approval.requestId),
  );
  const unmatchedChildApprovals = childThreadApprovals.filter(
    (entry) => !matchedSubagentThreadKeys.has(scopedThreadKey(entry.thread)),
  );
  // Share only the run fields that change the notes.
  const { runs, shownRunIds } = useStableHandoffRuns(runsProp, timelineEntries);
  const minimapItems = deriveTimelineMinimapItems(rows);
  const minimapRowIndices = minimapItems.map((item) => item.rowIndex);
  const restoreRowIndex =
    restoringThreadPosition && rememberedPosition?.atEnd === false
      ? rows.findIndex((row) => row.id === rememberedPosition.rowId)
      : -1;
  const restoringAlwaysRender =
    restoringThreadPosition && restoreRowIndex >= 0 ? { indices: [restoreRowIndex] } : undefined;
  const showsEmptyState =
    rows.length === 0 &&
    unmatchedPendingApprovals.length === 0 &&
    unmatchedChildApprovals.length === 0 &&
    !isWorking &&
    parentThreadLink === null &&
    historyControls === undefined &&
    footer === null &&
    footerStatus === null;
  const [listOpening, setListOpening] = useState<TimelineListOpening>(() =>
    nextListOpening({ mounted: false }, !showsEmptyState, listIdentityKey),
  );
  const nextOpening = nextListOpening(listOpening, !showsEmptyState, listIdentityKey);
  if (nextOpening !== listOpening) setListOpening(nextOpening);
  const listOpenedOn = nextOpening.mounted ? nextOpening.identity : null;
  const viewportRef = useRef<TimelineViewport | null>(null);
  const navigateTimeline = () => viewportRef.current?.navigate({ releasesFollow: true });
  const restoreReady = restoringThreadPosition && rows.length > 0;
  // Z: syncs LegendList's scroll position with which thread it shows. The list
  // is not keyed per thread and reports no "new data" event, and the restore
  // must land before paint, after LegendList's own layout effects applied the
  // new data. A citation request that arrives mid-restore takes over.
  const { findOpenAtOpening } = identityChanged ? { findOpenAtOpening: findOpen } : listState;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores LegendList's scroll position for the shown thread before paint, after the list's own layout
  useLayoutEffect(() => {
    const list = listRef.current;
    const viewport = viewportRef.current;
    if (!restoreReady || !list || !viewport) return;
    return startTimelinePositionRestore({
      list,
      viewport,
      listIdentityKey,
      listOpenedOn,
      rememberedPosition,
      citationPending: citationRequest !== null,
      releaseForFind: findOpenAtOpening,
      onPositioned: setPositionedThreadKey,
    });
  }, [
    citationRequest,
    findOpenAtOpening,
    listIdentityKey,
    listOpenedOn,
    listRef,
    rememberedPosition,
    restoreReady,
    viewportRef,
  ]);

  const [timelineViewportElement, setTimelineViewportElement] = useState<HTMLDivElement | null>(
    null,
  );
  // The pane header's height over the viewport, measured with the viewport.
  const [topInset, setTopInset] = useState(0);
  const {
    target: readyCitationRequest,
    positioning: citationPositioning,
    onListLoad: onCitationListLoad,
    alwaysRender: citationAlwaysRender,
  } = useAssistantCitationTarget({
    request: citationRequest,
    phase: citationRequest
      ? resolveCitationPhase({
          history: citationHistory,
          messageId: citationRequest.citation.messageId,
          entries: timelineEntries,
          rows,
        })
      : null,
    viewport: timelineViewportElement,
    onManualNavigation: navigateTimeline,
  });
  const [findListReady, setFindListReady] = useState(false);
  const handleListLoad = () => {
    onCitationListLoad();
    setFindListReady(true);
  };
  const [minimapHasPersistentGutter, setMinimapHasPersistentGutter] = useState(false);
  // Every full-screen viewer reports false when it unmounts, so a row that leaves the list
  // while full screen releases its pin too.
  const onAppFullscreenChange = (rowId: string, fullscreen: boolean) => {
    setFullscreenAppRowId((current) => (fullscreen ? rowId : current === rowId ? null : current));
  };
  const selectedRowIds = useSelectedTimelineRowIds(timelineViewportElement);
  const alwaysRenderIndices = [
    ...(restoringAlwaysRender?.indices ?? []),
    ...timelineRowSpanIndices(rows, selectedRowIds),
  ];
  // Screen readers can only reach headings in the DOM. Keeping the first and
  // last messages mounted lets heading navigation wrap to either end.
  const firstMessageRow = rows.find(isMessageRow);
  const lastMessageRow = rows.findLast(isMessageRow);
  const alwaysRenderKeys = [
    ...(firstMessageRow ? [firstMessageRow.id] : []),
    ...(lastMessageRow && lastMessageRow !== firstMessageRow ? [lastMessageRow.id] : []),
    ...pendingApprovalRowIds,
    ...(citationAlwaysRender?.keys ?? []),
    ...(fullscreenAppRowId === null ? [] : [fullscreenAppRowId]),
    ...new Set(
      [...playingAudioRows].filter(([audio]) => audio.isConnected).map(([, rowId]) => rowId),
    ),
  ];
  const alwaysRender =
    alwaysRenderIndices.length === 0 && alwaysRenderKeys.length === 0
      ? undefined
      : {
          ...(alwaysRenderIndices.length === 0 ? {} : { indices: alwaysRenderIndices }),
          ...(alwaysRenderKeys.length === 0 ? {} : { keys: alwaysRenderKeys }),
        };
  const [minimapHitStrip, setMinimapHitStrip] = useState({ left: 0, width: 0 });
  const [minimapCurrentIndex, setMinimapCurrentIndex] = useState<number | null>(null);
  const [minimapAtEnd, setMinimapAtEnd] = useState(false);
  const handleAnchorReady = (info: { anchorKey: string | undefined }) => {
    if (anchorMessageId !== null && info.anchorKey !== undefined) {
      onAnchorReady(anchorMessageId, info.anchorKey);
    }
  };
  const handleAnchorSizeChanged = (size: number) => {
    if (anchorMessageId !== null) {
      onAnchorSizeChanged(anchorMessageId, size);
    }
  };
  const anchoredEndSpaceConfig = resolveChatListAnchoredEndSpace(
    rows,
    anchorMessageId,
    (row) => (row.kind === "message" && row.message.role === "user" ? row.message.id : null),
    { anchorOffset: CHAT_TIMELINE_ANCHOR_OFFSET + topInset },
  );
  const anchoredEndSpace = anchoredEndSpaceConfig
    ? {
        ...anchoredEndSpaceConfig,
        onReady: handleAnchorReady,
        onSizeChanged: handleAnchorSizeChanged,
      }
    : undefined;
  const maintainVisibleContentPosition = {
    data: true,
    size: true,
  };

  const workingHistoryCollapsing = workingHistoryMoving && !workingHistoryOpen;
  const followHeldOff =
    citationPositioning ||
    (restoringThreadPosition && rememberedPosition?.atEnd === false) ||
    anchoredEndSpace !== undefined ||
    !liveFollowEnabled ||
    fullscreenAppRowId !== null;
  // While the list follows its end with animation it skips its content anchor, so rows growing
  // above the view (older history landing, then being measured) leave the offset behind and the
  // compositor scrolls through rows that are not mounted. The follow has no animation from the
  // history request (so none is in flight when rows land) until the list stops resizing.
  const firstRowId = rows[0]?.id;
  const [observedFirstRow, setObservedFirstRow] = useState({
    id: firstRowId,
    historyLandedIn: null as typeof rows | null,
  });
  if (observedFirstRow.id !== firstRowId) {
    const previousFirstIndex = rows.findIndex((row) => row.id === observedFirstRow.id);
    setObservedFirstRow({
      id: firstRowId,
      historyLandedIn: previousFirstIndex > 0 ? rows : null,
    });
  }
  const historyLandedIn = observedFirstRow.historyLandedIn;
  const [historySettledIn, setHistorySettledIn] = useState<typeof rows | null>(null);
  const historySettling = historyLandedIn !== null && historySettledIn !== historyLandedIn;
  const maintainScrollAtEnd =
    followHeldOff || workingHistoryMoving
      ? false
      : isWorking &&
          !syncing &&
          !prefersReducedMotion &&
          settlingListIdentity === null &&
          !historyControls?.loading &&
          !historySettling
        ? TIMELINE_MAINTAIN_SCROLL_AT_END_SMOOTH
        : TIMELINE_MAINTAIN_SCROLL_AT_END;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- waits for the list's size to stop changing after older history lands
  useEffect(() => {
    const state = listRef.current?.getState();
    if (!historyLandedIn || !state) return;
    let quietFrames = 0;
    let frames = 0;
    let frame = 0;
    const stopListening = state.listen("totalSize", () => {
      quietFrames = 0;
    });
    const check = () => {
      frames += 1;
      quietFrames += 1;
      if (quietFrames >= 2 || frames >= 60) setHistorySettledIn(historyLandedIn);
      else frame = requestAnimationFrame(check);
    };
    frame = requestAnimationFrame(check);
    return () => {
      stopListening();
      cancelAnimationFrame(frame);
    };
  }, [historyLandedIn, listRef]);
  const settleWorkingHistoryFollow = useStableCallback(() => {
    const list = listRef.current;
    const node = list?.getScrollableNode();
    if (followHeldOff || !list || !node) return;
    if (node.scrollHeight - node.clientHeight - node.scrollTop > node.clientHeight) {
      navigateTimeline();
    } else {
      void list.scrollToEnd({ animated: !prefersReducedMotion });
    }
  });

  const refreshMinimap = useStableCallback(() => {
    const state = listRef.current?.getState?.();
    if (restoringThreadPosition || state?.data !== rows) return;
    if (!state || minimapItems.length === 0) {
      return;
    }

    const firstBufferedIndex = state.startBuffered;
    const firstBufferedRow: HTMLElement | undefined =
      firstBufferedIndex == null ? undefined : state.elementAtIndex(firstBufferedIndex);
    const firstBufferedTop =
      firstBufferedIndex == null ? undefined : state.positionAtIndex(firstBufferedIndex);
    const viewport = listRef.current?.getScrollableNode() ?? undefined;
    // Cached row positions exclude the header and pending scroll adjustments.
    const scroll =
      firstBufferedRow && viewport && firstBufferedTop !== undefined
        ? firstBufferedTop +
          viewport.getBoundingClientRect().top -
          firstBufferedRow.getBoundingClientRect().top
        : state.scroll;
    const visibleRange = resolveTimelineMinimapVisibleRange({ ...state, scroll });
    // Long threads share a strip between items; it is in view if any of them is.
    const stripsInView = new Map<HTMLSpanElement, boolean>();
    for (const [index, item] of minimapItems.entries()) {
      const strip = minimapStripMap.get(item.id);
      if (!strip) continue;
      const inView = isTimelineMinimapTurnVisible(
        item.rowIndex,
        minimapItems[index + 1]?.rowIndex,
        visibleRange.start,
        visibleRange.end,
      );
      stripsInView.set(strip, inView || stripsInView.get(strip) === true);
    }
    for (const [strip, inView] of stripsInView) {
      const next = inView ? "true" : "false";
      // Avoid dirtying style state on every scroll tick for unchanged strips.
      if (strip.dataset.inView !== next) {
        strip.dataset.inView = next;
      }
    }
    // Ignore rows ending within the offset minimap navigation leaves above its target, or
    // Next turn keeps retargeting the same row. 1px absorbs device-pixel scroll rounding.
    const currentInset = TIMELINE_MINIMAP_TARGET_OFFSET + 1;
    const currentRange = resolveTimelineMinimapVisibleRange({
      ...state,
      scroll: scroll + currentInset,
      scrollLength: state.scrollLength - currentInset,
    });
    const nextCurrentIndex = resolveTimelineMinimapCurrentIndex({
      visibleStart: currentRange.start,
      visibleEnd: currentRange.end,
      rowIndices: minimapRowIndices,
    });
    setMinimapCurrentIndex((current) =>
      current === nextCurrentIndex ? current : nextCurrentIndex,
    );
    // The exact bottom, not the follow re-arm zone: Next can still scroll inside that zone.
    setMinimapAtEnd(
      viewport !== undefined &&
        viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 1,
    );
  });

  const minimapRefreshFrameRef = useRef<number | null>(null);
  const scheduleMinimapRefresh = useStableCallback(() => {
    if (minimapRefreshFrameRef.current !== null) return;
    // LegendList recycles row containers before React commits their positions.
    minimapRefreshFrameRef.current = requestAnimationFrame(() => {
      minimapRefreshFrameRef.current = null;
      refreshMinimap();
    });
  });

  // Undrawn (hidden pane or window), the list still sizes rows it re-renders, at that hidden
  // layout's width, and gets no resize report. Shown again, a row back at its last reported size
  // reports nothing and keeps the hidden size, so the shown list measures its mounted rows again.
  const noteItemSizeChanged = useStableCallback(() => {
    if (!paneVisible || document.visibilityState !== "visible") sizedWhileHiddenRef.current = true;
    scheduleMinimapRefresh();
  });
  const remeasureRowsSizedWhileHidden = useStableCallback(() => {
    if (!sizedWhileHiddenRef.current || !paneVisible || document.visibilityState !== "visible") {
      return;
    }
    sizedWhileHiddenRef.current = false;
    setDrawnSizeEpoch((epoch) => epoch + 1);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-measures rows sized while the pane was hidden before the shown pane paints
  useLayoutEffect(() => {
    if (paneVisible) remeasureRowsSizedWhileHidden();
  }, [paneVisible, remeasureRowsSizedWhileHidden]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the window coming back to re-measure rows sized while it was hidden
  useEffect(() => {
    let frame = 0;
    // The first frame after the window shows lays it out at its shown size.
    const stop = subscribeDocumentReturn(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(remeasureRowsSizedWhileHidden);
    });
    return () => {
      stop();
      cancelAnimationFrame(frame);
    };
  }, [remeasureRowsSizedWhileHidden]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the minimap skips refreshes until the restore commits, and the restore can land without a scroll event
  useLayoutEffect(() => {
    if (!restoringThreadPosition) scheduleMinimapRefresh();
  }, [restoringThreadPosition, scheduleMinimapRefresh]);

  // The measurement the last remember wrote, so a follow release can rewrite
  // it without reading render state from a listener.
  const lastRememberedRef = useRef<{
    readonly data: unknown;
    readonly threadKey: string;
    readonly position: Parameters<typeof rememberTimelinePosition>[1];
  } | null>(null);
  const rememberPosition = (followingEnd: boolean) => {
    const state = listRef.current?.getState?.();
    if (restoringThreadPosition || state?.data !== rows) return undefined;
    const isAtEnd = resolveTimelineIsAtEnd(state);
    const position = state.data.length ? resolveWorkGroupScrollAnchor(state) : undefined;
    if (position && isAtEnd !== undefined) {
      const index = state.indexByKey(position.rowId);
      const row = index === undefined ? undefined : state.elementAtIndex(index);
      const element = listRef.current?.getScrollableNode();
      if (row && element) {
        const measured = {
          ...position,
          offsetWithinRow: element.getBoundingClientRect().top - row.getBoundingClientRect().top,
          scrollOffset: element.scrollTop,
          atEnd: isAtEnd,
          disclosures: {
            runs: paintedExpandedRunIds,
            workGroups: paintedExpandedWorkGroupIds,
            attempts: paintedExpandedAttemptIds,
            workGroupState: workGroupViewState,
          },
        };
        lastRememberedRef.current = { data: rows, threadKey: listIdentityKey, position: measured };
        rememberTimelinePosition(listIdentityKey, measured, followingEnd);
      }
    }
    return isAtEnd;
  };
  // A follow release without a scroll after it would leave the position
  // remembered as following.
  const rememberReleasedPosition = () => {
    const last = lastRememberedRef.current;
    if (last && listRef.current?.getState().data === last.data) {
      rememberTimelinePosition(last.threadKey, last.position, false);
    }
  };

  const rememberPositionOnUnmount = useStableCallback(() =>
    rememberPosition(liveFollowEnabled && !anchoredEndSpace),
  );
  const gapRowsKey = gapSeamsKey(
    historyGapSeamsByRow(historyControls?.gaps, rows, timelineRowHistoryEndOrdinal),
  );
  // Rebuilt from the key, so a streamed row update keeps renderItem and the rows it renders.
  const gapSeamsByRow = gapSeamsFromKey(gapRowsKey);
  const historyAutoLoadSuppressed =
    restoringThreadPosition ||
    settlingListIdentity !== null ||
    findActive ||
    citationPositioning ||
    anchoredEndSpace !== undefined;
  const historyAutoLoadRef = useRef<ThreadHistoryAutoLoadState>(
    INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE,
  );
  const autoLoadThreadKeyRef = useRef(listIdentityKey);
  const autoLoadSettleFrameRef = useRef<number | null>(null);
  const headerSizeRef = useRef(0);
  const handleListMetricsChange = useStableCallback((metrics: { readonly headerSize: number }) => {
    headerSizeRef.current = Number.isFinite(metrics.headerSize) ? metrics.headerSize : 0;
    scheduleMinimapRefresh();
  });
  const cancelAutoLoadSettleFrame = () => {
    if (autoLoadSettleFrameRef.current !== null) {
      cancelAnimationFrame(autoLoadSettleFrameRef.current);
      autoLoadSettleFrameRef.current = null;
    }
  };
  const dispatchHistoryAutoLoad = (type: "scroll" | "intent-up" | "sync" | "layout-settled") => {
    if (historyControls === undefined && historyAutoLoadRef.current.phase === "idle") return;
    const listState = listRef.current?.getState?.();
    const scrollNode = listRef.current?.getScrollableNode();
    if (!listState || !scrollNode || listState.data !== rows) return;
    const viewport: ThreadHistoryAutoLoadViewport = {
      scrollOffset: scrollNode.scrollTop,
      viewportSize: scrollNode.clientHeight,
      contentSize: scrollNode.scrollHeight,
      timestampMs: performance.now(),
      suppressed: historyAutoLoadSuppressed,
    };
    const gaps: ThreadHistoryAutoLoadGap[] = [];
    if (gapSeamsByRow.size > 0 && historyControls?.onLoadGap) {
      const headerSize = headerSizeRef.current;
      for (const [rowId, seams] of gapSeamsByRow) {
        const rowPosition = rowId === null ? undefined : listState.positionByKey(rowId);
        const offset =
          rowId === null
            ? scrollNode.scrollHeight
            : rowPosition !== undefined && Number.isFinite(rowPosition)
              ? headerSize + rowPosition
              : Number.NaN;
        for (const seamItemId of seams) {
          gaps.push({ seamItemId, offset });
        }
      }
    }
    const firstRow = rows[0];
    const leadingItemId =
      firstRow === undefined
        ? null
        : firstRow.kind === "work" || firstRow.kind === "work-live"
          ? (firstRow.groupedEntries[0]?.id ?? firstRow.id)
          : firstRow.id;
    const boundary: ThreadHistoryAutoLoadBoundary = {
      hasMoreHistory: historyControls?.hasMoreHistory ?? false,
      loading: historyControls?.loading ?? false,
      error: historyControls?.error ?? null,
      leadingItemId,
      gaps,
    };
    const next = transitionThreadHistoryAutoLoad(historyAutoLoadRef.current, {
      type,
      viewport,
      boundary,
    });
    historyAutoLoadRef.current = next.state;
    if (next.effect?.type === "load" && historyControls) {
      if (next.effect.target.kind === "top") {
        historyControls.onLoadEarlier();
      } else {
        void historyControls.onLoadGap?.(next.effect.target.seamItemId);
      }
    }
  };
  const dispatchHistoryAutoLoadStable = useStableCallback(dispatchHistoryAutoLoad);

  const handleScroll = () => {
    if (restoringThreadPosition || listRef.current?.getState?.().data !== rows) return;
    const isAtEnd = rememberPosition(liveFollowEnabled && !anchoredEndSpace);
    if (isAtEnd !== undefined && !citationPositioning) {
      onIsAtEndChange(isAtEnd);
    }
    scheduleMinimapRefresh();
    if (historyControls !== undefined || historyAutoLoadRef.current.phase !== "idle") {
      dispatchHistoryAutoLoad("scroll");
    }
  };
  const handleScrollStable = useStableCallback(handleScroll);
  const historyHasMore = historyControls?.hasMoreHistory ?? false;
  const historyLoading = historyControls?.loading ?? false;
  const historyError = historyControls?.error ?? null;
  const firstHistoryRow = rows[0];
  const historyLeadingItemId =
    firstHistoryRow === undefined
      ? null
      : firstHistoryRow.kind === "work" || firstHistoryRow.kind === "work-live"
        ? (firstHistoryRow.groupedEntries[0]?.id ?? firstHistoryRow.id)
        : firstHistoryRow.id;
  const historyGapsSignature =
    historyControls?.gaps?.map((gap) => `${gap.seamItemId}:${gap.ordinal}`).join(",") ?? "";
  const syncHistoryAutoLoadStable = useStableCallback(
    (snapshot: {
      readonly threadKey: string;
      readonly hasMoreHistory: boolean;
      readonly loading: boolean;
      readonly error: string | null;
      readonly leadingItemId: string | null;
      readonly gapsSignature: string;
      readonly suppressed: boolean;
    }) => {
      if (autoLoadThreadKeyRef.current !== snapshot.threadKey) {
        autoLoadThreadKeyRef.current = snapshot.threadKey;
        cancelAutoLoadSettleFrame();
        historyAutoLoadRef.current = transitionThreadHistoryAutoLoad(historyAutoLoadRef.current, {
          type: "reset",
        }).state;
      }
      dispatchHistoryAutoLoad("sync");
      if (historyAutoLoadRef.current.phase !== "settling") {
        cancelAutoLoadSettleFrame();
        return undefined;
      }
      cancelAutoLoadSettleFrame();
      autoLoadSettleFrameRef.current = requestAnimationFrame(() => {
        autoLoadSettleFrameRef.current = null;
        if (historyAutoLoadRef.current.phase === "settling") {
          dispatchHistoryAutoLoadStable("layout-settled");
        }
      });
      return () => cancelAutoLoadSettleFrame();
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs the imperative scroll history auto-loader with thread switches, load completion, and layout settle
  useEffect(
    () =>
      syncHistoryAutoLoadStable({
        threadKey: listIdentityKey,
        hasMoreHistory: historyHasMore,
        loading: historyLoading,
        error: historyError,
        leadingItemId: historyLeadingItemId,
        gapsSignature: historyGapsSignature,
        suppressed: historyAutoLoadSuppressed,
      }),
    [
      historyAutoLoadSuppressed,
      historyError,
      historyGapsSignature,
      historyHasMore,
      historyLeadingItemId,
      historyLoading,
      listIdentityKey,
      syncHistoryAutoLoadStable,
    ],
  );
  const citationPositioningIdentityRef = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- citation positioning suppresses onIsAtEndChange during scroll, and settling emits no further scroll event
  useLayoutEffect(() => {
    if (citationPositioning) {
      citationPositioningIdentityRef.current = listIdentityKey;
      return;
    }
    const settledSameThread = citationPositioningIdentityRef.current === listIdentityKey;
    citationPositioningIdentityRef.current = null;
    if (settledSameThread) handleScrollStable();
  }, [citationPositioning, handleScrollStable, listIdentityKey]);

  const measureTimelineGutter = (viewportElement: HTMLElement) => {
    const lane = viewportElement.querySelector<HTMLElement>("[data-timeline-root]");
    // ChatCanvas can shift the lane off center, so measure the gutter the minimap sits in.
    const sideGutter = lane
      ? lane.getBoundingClientRect().left - viewportElement.getBoundingClientRect().left
      : 0;
    const nextHasPersistentGutter = resolveTimelineMinimapHasPersistentGutter(sideGutter);
    setMinimapHasPersistentGutter((current) =>
      current === nextHasPersistentGutter ? current : nextHasPersistentGutter,
    );
    const nextHitStrip = resolveTimelineMinimapHitStrip(sideGutter);
    setMinimapHitStrip((current) =>
      current.left === nextHitStrip.left && current.width === nextHitStrip.width
        ? current
        : nextHitStrip,
    );
    setTopInset(readTimelineTopInset(listRef.current?.getScrollableNode()));
  };
  // Rows added, removed or rewrapped (chat width) change the content size,
  // which moves the scroll position, the overflow, and the content lane width.
  const handleContentSizeChanged = useStableCallback((laidOutData: unknown) => {
    // The first laid-out content of a newly shown thread ends its settling; a
    // frame the previous thread scheduled laid out the previous thread's rows.
    if (laidOutData === rows) {
      setSettlingListIdentity((current) => (current === listIdentityKey ? null : current));
      if (historyAutoLoadRef.current.phase === "settling") {
        cancelAutoLoadSettleFrame();
        dispatchHistoryAutoLoad("layout-settled");
      }
    }
    handleScroll();
  });
  // The content lane only moves or changes width with the viewport, the chat
  // width setting or the canvas insets (which resize its row frame), never with
  // streamed content; measuring per content frame would force a layout on every chunk.
  const measuredLaneWidthRef = useRef<string | null>(null);
  const observeLaneWidth = (lane: HTMLDivElement | null) => {
    const frame = lane?.parentElement;
    if (!lane || !frame) return;
    return observeResize([frame, lane], () => {
      const widths = `${frame.clientWidth}:${lane.clientWidth}`;
      if (widths === measuredLaneWidthRef.current) return;
      measuredLaneWidthRef.current = widths;
      const viewportElement = lane.closest<HTMLElement>("[data-assistant-citation-viewport]");
      if (viewportElement) measureTimelineGutter(viewportElement);
    });
  };
  const attachTimelineViewportElement = (viewportElement: HTMLDivElement | null) => {
    setTimelineViewportElement(viewportElement);
    if (!viewportElement) return;
    const stopObserving = observeResize(viewportElement, () => {
      measureTimelineGutter(viewportElement);
      scheduleMinimapRefresh();
    });
    return () => {
      stopObserving();
      setTimelineViewportElement(null);
    };
  };

  // Built from props after the last hook so the compiler can memoize the row context; a map
  // made before a hook would rebuild it, and re-render every row, on each streamed update.
  const visiblePendingApprovals =
    pendingApprovals.length === 0
      ? EMPTY_PENDING_APPROVALS
      : pendingApprovals.filter(isVisiblePendingApproval);
  const pendingApprovalsByRequestId =
    visiblePendingApprovals.length === 0
      ? EMPTY_PENDING_APPROVALS_BY_ID
      : new Map(visiblePendingApprovals.map((approval) => [approval.requestId, approval]));
  const activeShortcutRequestId =
    visiblePendingApprovals.find((approval) => approval.responseCapability === "live")?.requestId ??
    null;
  const childApprovalsByThreadKey = (() => {
    if (childThreadApprovals.length === 0) return EMPTY_CHILD_APPROVALS_BY_THREAD_KEY;
    const grouped = new Map<string, ChildThreadApproval[]>();
    for (const entry of childThreadApprovals) {
      const key = scopedThreadKey(entry.thread);
      const list = grouped.get(key);
      if (list) list.push(entry);
      else grouped.set(key, [entry]);
    }
    return grouped;
  })();
  const approvalState: TimelineApprovalState = {
    pendingApprovals: pendingApprovalsByRequestId,
    activeShortcutRequestId,
    respondingRequestIds,
    resolvedApprovalDecisions,
    childApprovalsByThreadKey,
    canOperateThread,
    onRespondToApproval,
    onApprovalAnswered,
  };
  const wakeUpsRail = wakeUpsRailRows(wakeUpsRailKey(rows));
  const wakeUpsRailInteraction = {
    hoveredFoldId: hoveredWakeUpsFoldId,
    onHover: setHoveredWakeUpsFoldId,
    onCollapse: collapseWakeUpsFromRail,
  };
  const sharedState: TimelineRowSharedState = {
    citationRequest: readyCitationRequest,
    onReplyToResponse,
    listRef,
    timestampFormat,
    routeThreadKey,
    threadRef: citationThreadRef,
    markdownCwd,
    resolvedTheme,
    workspaceRoot,
    windowsHost,
    skills,
    runs,
    shownRunIds,
    activeThreadEnvironmentId,
    onRevertToTurnCount,
    onRunShellCommand,
    findActive,
    onImageExpand,
    onFileOpen,
    onUseArtifactTemplate,
    onSendAppMessage,
    onAppFullscreenChange,
    onFileDownload,
    openPullRequest,
    onOpenToolDiff,
    onOpenThread,
    renderHtmlRender,
    turnItemSource,
    workflowOpening,
    onForkFromRun,
    onToggleTurnFold,
    onToggleAttemptFold,
    onToggleWorkGroup,
    onToggleWorkEntry: (anchorKey) => preserveDisclosurePosition(anchorKey, true),
    onCancelWorktreeSetup: onCancelWorktreeSetup ?? null,
    retryableWorkspacePreparationRunIds,
    onRetryWorkspacePreparation: onRetryWorkspacePreparation ?? null,
    onWorktreeSetupWorkLocally: onWorktreeSetupWorkLocally ?? null,
    onOpenWorktreeSetupTerminal: onOpenWorktreeSetupTerminal ?? null,
    onToggleWorkingHistory,
    onWorkingHistoryMoving: setWorkingHistoryMoving,
    onWorkingHistorySettled: settleWorkingHistoryFollow,
    onFocusComposer: onFocusComposer ?? null,
    workGroupViewState,
  };
  const compactionAwaitingRow =
    isCompacting &&
    !rawRows.some(
      (row) =>
        (row.kind === "context-compaction" && row.active) ||
        (row.kind === "working" && row.compacting),
    );
  const activityState: TimelineRowActivityState = {
    isWorking,
    isCompacting: compactionAwaitingRow,
    isRevertingCheckpoint,
    worktreeSetup:
      worktreeSetup?.phase === "running" || worktreeSetup?.phase === "done" ? worktreeSetup : null,
    turnEnded: latestRun?.turnEnded === true,
    activeTurnStartedAt,
    awaitingUser: awaitingUser !== null,
    isPreparingWorktree,
    providerStartingLabel,
    providerStarting,
    latestRunId: latestRun?.runId ?? null,
    pendingRequest: isWorking ? pendingRequest : null,
    usageLimit,
    threadErrorMessage,
    liveAnswerPreview:
      isWorking && toolCallVisibility === "zen" ? liveAnswerPreview(timelineEntries) : null,
  };
  // Mounted in both the empty and filled timeline so a thread's first turn
  // starts from a baseline instead of a fresh, silent region.
  const activityAnnouncer = (
    <ThreadActivityAnnouncer
      threadKey={announceTurnStatus ? listIdentityKey : null}
      status={awaitingUser ?? (isWorking ? "working" : "idle")}
      requestId={awaitingRequestId}
      runId={announcedRun?.runId ?? null}
      runStatus={announcedRun?.status ?? null}
      detailBehind={detailBehindShell}
      level={screenReaderAnnouncements}
      entries={screenReaderAnnouncements === "status" ? EMPTY_TIMELINE_ENTRIES : timelineEntries}
      workspaceRoot={workspaceRoot}
      windowsHost={windowsHost}
    />
  );
  const listHeaderLeadingContent =
    parentThreadLink === null ? (
      topFadeEnabled ? (
        TIMELINE_LIST_FADE_HEADER
      ) : (
        TIMELINE_LIST_HEADER
      )
    ) : (
      <div className="messages-timeline-row-frame">
        <div className="chat-content-lane pt-1 sm:pt-2" data-sidebar-slide-track="center">
          {parentThreadLink.sideChat ? (
            <SideChatContextLine
              environmentId={activeThreadEnvironmentId}
              title={parentThreadLink.title}
              open={parentThreadLink.open}
              handoff={parentThreadLink.handoff ?? null}
            />
          ) : (
            <TimelineSystemDivider
              label={
                parentThreadLink.relation?.label ??
                gt({
                  context: "divider label; the parent thread title follows as a link",
                })`Subagent of`
              }
              detail={
                parentThreadLink.environmentLabel === undefined
                  ? parentThreadLink.title
                  : gt`${{ title: parentThreadLink.title }} on ${{ environment: parentThreadLink.environmentLabel }}`
              }
              icon={BotIcon}
              {...(parentThreadLink.open === undefined
                ? {}
                : {
                    actionLabel: parentThreadLink.relation?.actionLabel ?? gt`Open parent thread`,
                    onAction: parentThreadLink.open,
                  })}
            />
          )}
        </div>
      </div>
    );
  const listHeader = (
    <>
      {TIMELINE_TOP_INSET}
      {parentThreadLink === null ? listHeaderLeadingContent : null}
      {historyControls ? <TimelineHistoryControl {...historyControls} /> : null}
      {parentThreadLink !== null ? listHeaderLeadingContent : null}
    </>
  );

  const keepEndOnViewportResize = useStableCallback(() => {
    const list = listRef.current;
    const scrollNode = list?.getScrollableNode();
    if (!maintainScrollAtEnd || !scrollNode) return;
    if (!list?.getState().isWithinMaintainScrollAtEndThreshold) return;
    scrollNode.scrollTop = scrollNode.scrollHeight - scrollNode.clientHeight;
  });

  const lastUserRowId = timelineEntries.findLast(
    (row) => row.kind === "message" && row.message.role === "user",
  )?.id;
  const lastEntryId = timelineEntries.at(-1)?.id;
  const revealNewUserMessage = useStableCallback(
    (
      previous: { identity: string; rowId: string | undefined; lastEntryId: string | undefined },
      list: LegendListRef,
    ) => {
      if (previous.identity !== listIdentityKey || !liveFollowEnabled) {
        previous.identity = listIdentityKey;
        previous.rowId = lastUserRowId;
        previous.lastEntryId = lastEntryId;
        return;
      }
      if (previous.rowId === lastUserRowId || !lastUserRowId) {
        previous.lastEntryId = lastEntryId;
        return;
      }
      // A prompt above the entry that was last came with older history, not from a send.
      const shownLastIndex = timelineEntries.findIndex(
        (entry) => entry.id === previous.lastEntryId,
      );
      if (shownLastIndex > timelineEntries.findIndex((entry) => entry.id === lastUserRowId)) {
        previous.rowId = lastUserRowId;
        previous.lastEntryId = lastEntryId;
        return;
      }
      // A hidden window fires no scroll events and runs no frames, so the list would not hear
      // the move; the window's return reveals it before its first frame.
      if (document.visibilityState !== "visible") return;
      const state = list.getState();
      if (state.data !== rows) return;
      const index = state.indexByKey(lastUserRowId);
      const row = index === undefined ? undefined : state.elementAtIndex(index);
      const element = list.getScrollableNode();
      if (!row || !element || row.getBoundingClientRect().height === 0) return;
      previous.rowId = lastUserRowId;
      previous.lastEntryId = lastEntryId;
      const end = Math.max(0, element.scrollHeight - element.clientHeight);
      const offset = anchoredEndSpace
        ? Math.max(
            0,
            Math.min(
              end,
              element.scrollTop +
                row.getBoundingClientRect().top -
                element.getBoundingClientRect().top -
                CHAT_TIMELINE_ANCHOR_OFFSET,
            ),
          )
        : end;
      element.scrollTop = offset;
      void list.scrollToOffset({ offset, animated: false });
    },
  );

  const registerTimeline = useRegisterChatCanvasTimeline();
  const shouldPreserveReadingPosition = useStableCallback(
    () =>
      !liveFollowEnabled &&
      !anchoredEndSpace &&
      !findActive &&
      !citationPositioning &&
      !restoringThreadPosition,
  );
  // Stable so the list attaches once per mount, not on every render.
  const setTimelineList = useStableCallback((list: LegendListRef | null) => {
    listRef.current = list;
    const scrollNode: HTMLElement | null = list?.getScrollableNode() ?? null;
    registerTimeline?.(scrollNode);
    const stopKeepingEndOnResize = scrollNode
      ? observeResize(scrollNode, keepEndOnViewportResize)
      : undefined;
    const viewport = scrollNode
      ? attachTimelineViewport(
          scrollNode,
          (frame) => {
            const rowId =
              frame.closest<HTMLElement>("[data-timeline-row-id]")?.dataset.timelineRowId;
            if (rowId && list) {
              list.cancelScroll();
              list.anchorVisibleContent({ key: rowId });
            }
          },
          () => layoutPaneFocusedRef.current,
        )
      : null;
    viewportRef.current = viewport;
    const stopPreservingReadingPosition = scrollNode
      ? preserveReadingPosition(scrollNode, shouldPreserveReadingPosition)
      : undefined;
    const stopListeningToViewportNavigation = viewport?.subscribe((navigation) => {
      if (
        (navigation.source === "wheel" || navigation.source === "key") &&
        navigation.direction === "up" &&
        scrollNode &&
        scrollNode.scrollTop <= 1
      ) {
        dispatchHistoryAutoLoadStable("intent-up");
      }
    });
    const detachViewport = viewport ? onViewportAttach?.(viewport) : undefined;
    const stopRememberingRelease = viewport?.onFollowReleased(rememberReleasedPosition);
    const previousUserMessage = { identity: listIdentityKey, rowId: lastUserRowId, lastEntryId };
    let contentSizeFrame: number | null = null;
    // LegendList lays rows out from layout effects; the next frame sees them settled.
    let scheduledData: unknown = null;
    const scheduleContentSizeChanged = () => {
      if (!list) return;
      revealNewUserMessage(previousUserMessage, list);
      const laidOutData = list.getState().data;
      if (contentSizeFrame !== null) {
        if (scheduledData === laidOutData) return;
        cancelAnimationFrame(contentSizeFrame);
      }
      scheduledData = laidOutData;
      contentSizeFrame = requestAnimationFrame(() => {
        contentSizeFrame = null;
        handleContentSizeChanged(laidOutData);
      });
    };
    const stopListeningToContentSize = list
      ?.getState()
      .listen("totalSize", () => scheduleContentSizeChanged());
    const stopRevealingOnReturn = list
      ? subscribeDocumentReturn(() => revealNewUserMessage(previousUserMessage, list))
      : undefined;
    const stopListeningToHeaderSize = list?.getState().listen("headerSize", (size) => {
      headerSizeRef.current = Number.isFinite(size) ? size : 0;
    });
    scheduleContentSizeChanged();
    return () => {
      rememberPositionOnUnmount();
      stopKeepingEndOnResize?.();
      stopListeningToContentSize?.();
      stopRevealingOnReturn?.();
      stopListeningToHeaderSize?.();
      stopListeningToViewportNavigation?.();
      stopPreservingReadingPosition?.();
      stopRememberingRelease?.();
      cancelAutoLoadSettleFrame();
      headerSizeRef.current = 0;
      if (contentSizeFrame !== null) cancelAnimationFrame(contentSizeFrame);
      detachViewport?.();
      viewport?.dispose();
      if (viewportRef.current === viewport) viewportRef.current = null;
      if (minimapRefreshFrameRef.current !== null) {
        cancelAnimationFrame(minimapRefreshFrameRef.current);
        minimapRefreshFrameRef.current = null;
      }
      listRef.current = null;
      registerTimeline?.(null);
    };
  });

  useThreadFindPositionReader({
    threadKey: listIdentityKey,
    navigate: navigateTimeline,
    timelineViewportElement,
    findFoldRunIds,
    timelineEntries,
    latestRun,
    runningRunId,
    isWorking,
    runlessWorkActive,
    toolCallVisibility,
    turnWorkFold,
    rows,
    contentInsetEndAdjustment,
  });

  const activeFindDeferredTurnKey =
    activeFindMatch === null
      ? null
      : timelineEntries
          .flatMap((entry) => {
            if (entry.kind !== "work") return [];
            const deferredWork = entry.entry.projectedItem?.item.deferredWork;
            if (deferredWork?.deferredTurn !== true) return [];
            if (activeFindMatch.runId !== null && entry.entry.runId !== activeFindMatch.runId) {
              return [];
            }
            return [deferredWork.cursor];
          })
          .join("\n") || null;

  useThreadFindNavigation({
    // Find reveals its match only after the opening restore settles; both
    // scroll the list directly, so the restore would otherwise pull it back.
    listReady: findListReady && !restoringThreadPosition,
    historyControls,
    deferredTurnKey: activeFindDeferredTurnKey,
    entries: timelineEntries,
    container: timelineViewportElement,
    query: normalizedFindQuery,
    match: activeFindMatch,
    navigationId: findNavigationId,
    rowIndex: activeFindMatch ? rows.findIndex((row) => row.id === activeFindMatch.entryId) : -1,
    listRef,
    contentInsetEndAdjustment,
  });

  // LegendList moves rows one commit late; per-row providers prevent thread context leaks.
  const onAudioPlaybackChange = (rowId: string, event: SyntheticEvent) => {
    const audio = event.target;
    if (!(audio instanceof HTMLAudioElement)) return;
    setPlayingAudioRows((current) => {
      const playing = !audio.paused && !audio.ended;
      if (playing === current.has(audio)) return current;
      const next = new Map(current);
      if (playing) next.set(audio, rowId);
      else next.delete(audio);
      return next;
    });
  };
  const onAudioUnmount = useStableCallback((audio: HTMLAudioElement) => {
    setPlayingAudioRows((current) => {
      if (!current.has(audio)) return current;
      const next = new Map(current);
      next.delete(audio);
      return next;
    });
  });
  const onLoadGap = historyControls?.onLoadGap;
  // A string, so the footer stays the same element while rows stream.
  const footerGapSeamsKey = JSON.stringify(gapSeamsByRow.get(null) ?? []);
  const gapControls = (rowId: string | null) =>
    onLoadGap
      ? gapSeamsByRow
          .get(rowId)
          ?.map((seam) => (
            <TimelineHistoryGap
              key={seam}
              loading={historyLoading}
              onLoad={() => onLoadGap(seam)}
            />
          ))
      : null;
  const renderItem = ({ item }: { item: MessagesTimelineRow }) => (
    <TimelineRowCtx value={sharedState}>
      {gapControls(item.id)}
      <TimelineWakeUpsRailCtx value={wakeUpsRail}>
        <div
          className="messages-timeline-row-frame"
          data-fold-reveal={foldRevealBaseIds?.has(item.id) === false ? "" : undefined}
          onAnimationEnd={(event) => {
            if (event.target === event.currentTarget) setFoldRevealBaseIds(null);
          }}
          onPlayCapture={(event) => onAudioPlaybackChange(item.id, event)}
          onPauseCapture={(event) => onAudioPlaybackChange(item.id, event)}
          onEndedCapture={(event) => onAudioPlaybackChange(item.id, event)}
        >
          <div
            ref={observeLaneWidth}
            // An HTML preview can run wider than this lane, which stays the chat column's width.
            className={cn("chat-content-lane", item.kind !== "html-render" && "overflow-x-clip")}
            data-sidebar-slide-track="center"
            data-timeline-root="true"
          >
            <AudioPreviewUnmountContext value={onAudioUnmount}>
              <TimelineRowContent row={item} />
            </AudioPreviewUnmountContext>
          </div>
        </div>
      </TimelineWakeUpsRailCtx>
    </TimelineRowCtx>
  );
  const listExtraData = {
    identity: listIdentityKey,
    drawnSizeEpoch,
    rowCount: rows.length,
    sharedState,
    foldRevealBaseIds,
    wakeUpsRail,
    gapRowsKey,
    gapLoading: gapSeamsByRow.size > 0 && historyLoading,
  };
  const timelineListFooter = (
    <TimelineListFooter
      composerInset={anchoredEndSpace ? 0 : contentInsetEndAdjustment}
      onGrow={onFooterGrow}
      status={footerStatus}
    >
      <TimelineFooterGaps seamsKey={footerGapSeamsKey} onLoadGap={onLoadGap} />
      {footer}
      {unmatchedPendingApprovals.length > 0 || unmatchedChildApprovals.length > 0 ? (
        <TimelineRowCtx value={sharedState}>
          <div className="messages-timeline-row-frame">
            <div
              className="chat-content-lane overflow-x-clip"
              data-timeline-root="true"
              data-sidebar-slide-track="center"
            >
              <WorkLogBlock>
                {unmatchedPendingApprovals.map((approval) => (
                  <TimelinePendingApprovalRow key={approval.requestId} approval={approval} />
                ))}
                {unmatchedChildApprovals.map((entry) => (
                  <TimelineChildApprovalCard
                    key={JSON.stringify([
                      entry.thread.environmentId,
                      entry.thread.threadId,
                      entry.approval.requestId,
                    ])}
                    entry={entry}
                    onAnswered={onApprovalAnswered}
                    onOpenThread={() =>
                      onOpenThread(entry.thread.threadId, entry.thread.environmentId, "primary")
                    }
                  />
                ))}
              </WorkLogBlock>
            </div>
          </div>
        </TimelineRowCtx>
      ) : null}
    </TimelineListFooter>
  );

  const forwardMinimapWheel = (event: WheelEvent) => {
    const scrollNode = listRef.current?.getScrollableNode();
    if (scrollNode) forwardWheelToTimeline(event, scrollNode);
  };

  if (showsEmptyState) {
    if (hideEmptyPlaceholder) {
      return (
        <>
          {activityAnnouncer}
          <div className="h-full min-h-0" data-timeline-loading="true" />
        </>
      );
    }
    return (
      <>
        {activityAnnouncer}
        <div
          className="h-full ps-(--chat-lane-inset-start) pe-(--chat-lane-inset-end)"
          style={{ paddingBottom: emptyPlaceholderInset }}
        >
          <Empty size="compact" className="h-full">
            <EmptyMedia variant="icon">
              <MessageSquareIcon />
            </EmptyMedia>
            <EmptyHeader>
              <EmptyTitle>
                <T>No messages yet</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>Send a message to start the conversation.</T>
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </div>
      </>
    );
  }

  return (
    <TooltipProvider>
      {activityAnnouncer}
      <MarkdownFindContext value={findActive}>
        <TimelineWakeUpsRailInteractionCtx value={wakeUpsRailInteraction}>
          <TimelineRowActivityCtx value={activityState}>
            <TimelineApprovalCtx value={approvalState}>
              <TooltipScrollDismissArea
                ref={attachTimelineViewportElement}
                className="relative -mt-[var(--timeline-top-inset,0px)] h-[calc(100%+var(--timeline-top-inset,0px))] min-h-0"
                data-assistant-citation-viewport="true"
                // Scopes the find ::highlight rules in index.css to a timeline that is searching.
                data-thread-find-highlights={findActive ? "" : undefined}
                data-sidebar-slide-track="end"
                data-pane-slide-track="lane"
              >
                {(onCiteAssistantText || onAskAssistantTextInSideChat || readFromHere) &&
                citationThreadRef ? (
                  <AssistantSelectionToolbar
                    viewport={timelineViewportElement}
                    threadRef={citationThreadRef}
                    {...(onCiteAssistantText ? { onCite: onCiteAssistantText } : {})}
                    {...(getShortcutContext ? { getShortcutContext } : {})}
                    {...(onAskAssistantTextInSideChat
                      ? { onAskInSideChat: onAskAssistantTextInSideChat }
                      : {})}
                    {...(readFromHere ? { readFromHere } : {})}
                  />
                ) : null}
                <LegendList<MessagesTimelineRow>
                  ref={setTimelineList}
                  data={rows}
                  extraData={listExtraData}
                  keyExtractor={keyExtractor}
                  getItemType={getItemType}
                  renderItem={renderItem}
                  estimatedItemSize={90}
                  initialScrollAtEnd={
                    !findActive && citationRequest === null && rememberedPosition?.atEnd !== false
                  }
                  // Legend needs a data refresh to mount new pins without a scroll event.
                  dataVersion={`${readyCitationRequest?.key ?? listIdentityKey}:${alwaysRenderKeys.join(",")}`}
                  {...(alwaysRender ? { alwaysRender } : {})}
                  onLoad={handleListLoad}
                  {...(anchoredEndSpace ? { anchoredEndSpace } : {})}
                  contentInsetEndAdjustment={anchoredEndSpace ? contentInsetEndAdjustment : 0}
                  maintainScrollAtEnd={maintainScrollAtEnd}
                  // A restore owns the scroll position until it lands. Anchoring would
                  // move it for the previous thread's header as the list swaps threads.
                  maintainVisibleContentPosition={
                    findActive || citationPositioning || restoringThreadPosition
                      ? false
                      : maintainVisibleContentPosition
                  }
                  maintainScrollAtEndThreshold={1}
                  immediateWebShrinks={workingHistoryCollapsing}
                  onScroll={handleScroll}
                  onItemSizeChanged={noteItemSizeChanged}
                  onMetricsChange={handleListMetricsChange}
                  // Keyboard scrolling only moves the focused element; F6 and clicks land here.
                  tabIndex={-1}
                  data-workspace-focus-default
                  // LegendList defaults this to true and writes inline overflowX: "auto", overriding overflow-x-hidden.
                  showsHorizontalScrollIndicator={false}
                  className="messages-timeline-scroll scrollbar-gutter-both h-full min-h-0 scroll-pt-[var(--timeline-top-inset,0px)] overflow-x-hidden overscroll-y-contain [overflow-anchor:none]"
                  ListHeaderComponent={listHeader}
                  ListFooterComponent={timelineListFooter}
                />
                <TimelineMinimap
                  items={minimapItems}
                  hasPersistentGutter={minimapHasPersistentGutter}
                  hitStrip={minimapHitStrip}
                  currentIndex={minimapCurrentIndex}
                  atEnd={minimapAtEnd}
                  stripMap={minimapStripMap}
                  onWheel={forwardMinimapWheel}
                  onSelect={(item) => {
                    navigateTimeline();
                    const key = rows[item.rowIndex]?.id;
                    if (key === undefined) return;
                    // By key: rows landing above mid-animation would leave an index on another
                    // row, and the list would draw every row shifted until the animation ends.
                    void listRef.current?.scrollToKey({
                      key,
                      animated: !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
                      viewOffset:
                        TIMELINE_MINIMAP_TARGET_OFFSET +
                        readTimelineTopInset(listRef.current?.getScrollableNode()),
                    });
                  }}
                />
              </TooltipScrollDismissArea>
            </TimelineApprovalCtx>
          </TimelineRowActivityCtx>
        </TimelineWakeUpsRailInteractionCtx>
      </MarkdownFindContext>
    </TooltipProvider>
  );
});

function TimelineHistoryControl(props: MessagesTimelineHistoryControls) {
  const gt = useGT();
  const messages = useMessages();
  if (!props.hasMoreHistory && props.error === null) {
    return null;
  }
  return (
    <div className="messages-timeline-row-frame">
      <div className="chat-content-lane flex flex-col gap-1.5 pb-2">
        {props.hasMoreHistory ? (
          <TimelineHistoryDivider
            disabled={props.loading}
            aria-label={gt`Load earlier turns`}
            onClick={() => props.onLoadEarlier()}
          >
            {props.loading ? gt`Loading earlier turns…` : gt`Load earlier turns`}
          </TimelineHistoryDivider>
        ) : null}
        {props.error !== null ? (
          <p role="status" className="wrap-anywhere text-center text-muted-foreground text-xs">
            {threadErrorText(props.error, messages)}
          </p>
        ) : null}
      </div>
    </div>
  );
}

const NO_GAP_SEAMS: ReadonlyMap<string | null, ReadonlyArray<string>> = new Map();

function gapSeamsKey(seams: ReadonlyMap<string | null, ReadonlyArray<string>>): string {
  return seams.size === 0 ? "" : JSON.stringify([...seams]);
}

function gapSeamsFromKey(key: string): ReadonlyMap<string | null, ReadonlyArray<string>> {
  return key === "" ? NO_GAP_SEAMS : new Map(JSON.parse(key));
}

function TimelineFooterGaps({
  seamsKey,
  onLoadGap,
}: {
  seamsKey: string;
  onLoadGap: ((seamItemId: string) => Promise<unknown>) | undefined;
}) {
  if (!onLoadGap) return null;
  return (JSON.parse(seamsKey) as string[]).map((seam) => (
    <TimelineHistoryGap key={seam} onLoad={() => onLoadGap(seam)} />
  ));
}

function TimelineHistoryGap({
  loading = false,
  onLoad,
}: {
  loading?: boolean;
  onLoad: () => Promise<unknown>;
}) {
  const gt = useGT();
  return (
    <div className="messages-timeline-row-frame">
      <div className="chat-content-lane pb-4">
        <TimelineHistoryDivider
          dashed
          disabled={loading}
          onClick={() => {
            void onLoad();
          }}
        >
          {loading ? gt`Loading skipped turns…` : gt`Load skipped turns`}
        </TimelineHistoryDivider>
      </div>
    </div>
  );
}

function TimelineHistoryDivider({
  dashed = false,
  children,
  ...props
}: {
  readonly dashed?: boolean;
  readonly children: ReactNode;
  readonly disabled: boolean;
  readonly onClick: () => void;
  readonly "aria-label"?: string;
}) {
  const rule = cn("h-px flex-1", dashed ? "border-t border-dashed border-divider" : "bg-border/70");
  return (
    <button
      type="button"
      {...props}
      className="flex w-full cursor-pointer items-center gap-3 py-1.5 text-dim-foreground text-xs hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-default"
    >
      <span aria-hidden="true" className={rule} />
      <span className="shrink-0">{children}</span>
      <span aria-hidden="true" className={rule} />
    </button>
  );
}

function isMessageRow(row: MessagesTimelineRow) {
  return row.kind === "message" && row.message.role !== "system";
}

// LegendList recycles a row's container once it leaves the draw buffer, which
// moves a native selection's ends onto other rows. Pin the selected rows.
function useSelectedTimelineRowIds(viewport: HTMLElement | null) {
  const [rowIds, setRowIds] = useState<ReadonlyArray<string>>([]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document selectionchange to track which timeline rows a native selection covers
  useEffect(() => {
    if (!viewport) return;
    // A thread pop-out shows the timeline in another window than the one running this code.
    const viewportDocument = viewport.ownerDocument;
    const update = () => {
      const selection = viewportDocument.getSelection();
      const range =
        selection && !selection.isCollapsed && selection.rangeCount > 0
          ? selection.getRangeAt(0)
          : null;
      const next: string[] = [];
      if (range?.intersectsNode(viewport)) {
        for (const row of viewport.querySelectorAll<HTMLElement>("[data-timeline-row-id]")) {
          const rowId = row.dataset.timelineRowId;
          if (rowId && range.intersectsNode(row)) next.push(rowId);
        }
      }
      setRowIds((current) =>
        current.length === next.length && current.every((id, i) => id === next[i]) ? current : next,
      );
    };
    viewportDocument.addEventListener("selectionchange", update);
    return () => {
      viewportDocument.removeEventListener("selectionchange", update);
      setRowIds([]);
    };
  }, [viewport]);
  return rowIds;
}

// Rows between the selected ones are covered too, even if not mounted right now.
function timelineRowSpanIndices(
  rows: ReadonlyArray<MessagesTimelineRow>,
  rowIds: ReadonlyArray<string>,
): number[] {
  if (rowIds.length === 0) return [];
  const selected = new Set(rowIds);
  const first = rows.findIndex((row) => selected.has(row.id));
  const last = rows.findLastIndex((row) => selected.has(row.id));
  if (first < 0) return [];
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

function createTimelineKeyExtractor() {
  return (item: MessagesTimelineRow) => item.id;
}

// LegendList estimates unmeasured rows from their type's average. Long messages of equal length
// can differ in height by orders of magnitude, so each gets its own type to avoid nested-update loops.
// HTML renders range from 80 px to the 20,000 px fit cap, so one tall render would make every
// later one count as that tall until it is drawn.
function getItemType(item: MessagesTimelineRow) {
  if (item.kind === "html-render") return `html-render:${item.id}`;
  if (item.kind !== "message") return item.kind;
  const lengthBucket = Math.max(0, Math.floor(Math.log2(item.message.text.length / 1000)));
  const switchNote =
    item.switchHandoff ||
    (item.projectedItem?.item.type === "user_message" && item.projectedItem.item.modelSwitch);
  return lengthBucket < 2
    ? `message:${item.message.role}:${lengthBucket}${switchNote ? ":switch" : ""}`
    : `message:${item.message.id}`;
}

const TimelineRowContent = memo(function TimelineRowContent({ row }: { row: TimelineRow }) {
  const wakeUpsRail = use(TimelineWakeUpsRailCtx).get(row.id);
  const isExpandedToolGroup = row.kind === "work" && row.isExpandedToolGroup;
  const isWorkLogEvent =
    row.kind === "event" &&
    (row.projectedItem.item.type === "subagent" ||
      row.projectedItem.item.type === "run_interrupt_result");
  const command = row.kind === "message" && row.command?.standalone ? row.command : null;
  const isWorkLogRow =
    command !== null ||
    row.kind === "work" ||
    row.kind === "work-live" ||
    row.kind === "work-toggle" ||
    row.kind === "thinking";
  const isExpandedToolGroupHeader =
    row.kind === "work-toggle" ||
    ((row.kind === "work-live" || row.kind === "thinking") && row.expanded === true);

  return (
    <div
      className={cn(
        row.superseded && "ms-6",
        isWorkLogRow || isWorkLogEvent
          ? undefined
          : row.endsTurn || (row.kind === "background-activity" && row.precedesPrompt)
            ? // A turn ends here: the room a reply's footer and its pb-4 leave.
              row.endsTurn
              ? "pb-12"
              : "pb-4"
            : row.kind === "turn-fold" ||
                row.kind === "working" ||
                row.kind === "background-activity"
              ? "pb-1.5"
              : row.kind === "message" && row.groupedWithNext
                ? "pb-1"
                : row.kind === "message" && row.message.role === "user"
                  ? row.continuesPromptStack
                    ? "pb-2"
                    : "pb-3"
                  : (row.kind === "message" &&
                        row.message.role === "assistant" &&
                        !row.showAssistantMeta) ||
                      row.kind === "worktree-setup" ||
                      row.kind === "event" ||
                      row.kind === "attempt-fold" ||
                      row.kind === "html-render" ||
                      row.kind === "sent-message" ||
                      row.kind === "mcp-app" ||
                      row.kind === "viewed-images"
                    ? "pb-2"
                    : "pb-4",
        (row.kind === "message" && row.message.role === "assistant") ||
          row.kind === "assistant-meta"
          ? "group/assistant"
          : null,
        wakeUpsRail && "relative ps-6",
      )}
      data-superseded-content={row.superseded || undefined}
      data-timeline-row-id={row.id}
      data-timeline-row-kind={row.kind}
      data-message-id={
        row.kind === "message" || row.kind === "assistant-meta" ? row.message.id : undefined
      }
      data-message-role={row.kind === "message" ? row.message.role : undefined}
    >
      {wakeUpsRail ? (
        <WakeUpsRail
          foldId={wakeUpsRail.foldId}
          position={wakeUpsRail.position}
          bend={row.kind === "turn-fold" && !row.expanded && row.ending === "worked"}
        />
      ) : null}
      {isWorkLogRow ? (
        <WorkLogBlock
          continues={row.continuesWorkLog}
          precedesPrompt={row.precedesPrompt}
          layout={
            isExpandedToolGroup
              ? "group-content"
              : isExpandedToolGroupHeader
                ? "group-header"
                : "standalone"
          }
        >
          {row.kind === "work" ? (
            <WorkGroupSection
              anchorKey={row.id}
              groupedEntries={row.groupedEntries}
              isExpandedToolGroup={row.isExpandedToolGroup}
              displayLabel={row.displayLabel}
            />
          ) : null}
          {row.kind === "work-live" ? <LiveWorkEntryTimelineRow row={row} /> : null}
          {row.kind === "work-toggle" ? <WorkGroupToggleTimelineRow row={row} /> : null}
          {row.kind === "thinking" ? <ThinkingTimelineRow row={row} /> : null}
          {command && row.kind === "message" ? (
            <UserMessageRow row={row} compactCommand={command} />
          ) : null}
        </WorkLogBlock>
      ) : null}
      {row.kind === "turn-fold" ? <TurnFoldTimelineRow key={row.id} row={row} /> : null}
      {row.kind === "background-activity" ? <BackgroundActivityTimelineRow row={row} /> : null}
      {row.kind === "attempt-fold" ? <AttemptFoldTimelineRow row={row} /> : null}
      {row.kind === "context-compaction" ? <ContextCompactionTimelineRow row={row} /> : null}
      {row.kind === "message" && row.message.role === "user" && command === null ? (
        <UserMessageRow row={row} />
      ) : null}
      {row.kind === "message" && row.message.role === "assistant" ? (
        <AssistantTimelineRow row={row} />
      ) : null}
      {row.kind === "assistant-meta" ? <AssistantMetaTimelineRow row={row} /> : null}
      {row.kind === "proposed-plan" ? <ProposedPlanTimelineRow row={row} /> : null}
      {row.kind === "html-render" ? <HtmlRenderTimelineRow row={row} /> : null}
      {row.kind === "sent-message" ? <SentMessageTimelineRow row={row} /> : null}
      {row.kind === "viewed-images" ? <ViewedImagesTimelineRow row={row} /> : null}
      {row.kind === "mcp-app" ? <McpAppTimelineRow row={row} /> : null}
      {row.kind === "working" ? <WorkingTimelineRow row={row} /> : null}
      {row.kind === "worktree-setup" ? <WorktreeSetupTimelineRow row={row} /> : null}
      {row.kind === "event" ? <V2EventTimelineRow row={row} /> : null}
    </div>
  );
});

function WakeUpsRail({
  foldId,
  position,
  bend,
}: {
  foldId: string;
  position: "body" | "end";
  bend: boolean;
}) {
  const { hoveredFoldId, onHover, onCollapse } = use(TimelineWakeUpsRailInteractionCtx);
  const press = useRef<{ x: number; y: number } | null>(null);
  const hovered = hoveredFoldId === foldId;
  return (
    <div
      aria-hidden="true"
      data-wake-ups-rail={foldId}
      className={cn(
        "absolute inset-y-0 start-0 w-6 cursor-pointer before:pointer-events-none before:absolute before:start-[11px] before:top-0 before:w-px",
        hovered ? "before:bg-dim-foreground/50" : "before:bg-border",
        position === "body"
          ? "before:bottom-0"
          : bend
            ? cn(
                "before:bottom-1.5 before:w-[13px] before:rounded-bl-md before:border-b before:border-s before:bg-transparent",
                hovered ? "before:border-dim-foreground/50" : "before:border-border",
              )
            : "before:bottom-3",
      )}
      onPointerEnter={() => onHover(foldId)}
      onPointerLeave={() => {
        press.current = null;
        onHover(null);
      }}
      onPointerDown={(event) => {
        press.current = event.button === 0 ? { x: event.clientX, y: event.clientY } : null;
      }}
      onPointerMove={(event) => {
        if (
          press.current &&
          Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > 5
        )
          press.current = null;
      }}
      onPointerCancel={() => {
        press.current = null;
      }}
      onPointerUp={(event) => {
        const start = press.current;
        press.current = null;
        if (
          event.button === 0 &&
          start &&
          Math.hypot(event.clientX - start.x, event.clientY - start.y) <= 5 &&
          !window.getSelection()?.toString()
        )
          onCollapse(foldId);
      }}
    />
  );
}

function WorktreeSetupTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "worktree-setup" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const terminalId = row.snapshot.setupScript?.terminalId ?? null;
  const openTerminal = ctx.onOpenWorktreeSetupTerminal;
  return (
    <WorktreeSetupRows
      environmentId={ctx.activeThreadEnvironmentId}
      snapshot={row.snapshot}
      onOpenTerminal={openTerminal && terminalId ? () => openTerminal(terminalId) : null}
    />
  );
}

function ContextCompactionTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "context-compaction" }>;
}) {
  const gt = useGT();
  const label =
    row.title && row.compacted
      ? row.tokenCounts
        ? gt`${{ title: row.title }} ${{ before: row.tokenCounts.before }} → ${{ after: row.tokenCounts.after }} tokens`
        : row.title
      : row.label;
  return (
    <div
      role="separator"
      aria-label={row.failure ? `${label}: ${row.failure}` : label}
      className="min-w-0"
    >
      <TimelineSystemDivider
        label={label}
        icon={row.failed ? CircleAlertIcon : Minimize2Icon}
        tone={row.failed ? "danger" : "neutral"}
        detail={row.failure ?? null}
        wrapDetail
        active={row.active}
      />
    </div>
  );
}

function useDeferredWorkLoading(
  row: { expanded: boolean; deferredWorkItemIds?: ReadonlyArray<string> },
  onToggle: () => void,
) {
  const gt = useGT();
  const ctx = use(TimelineRowCtx);
  const loadWork = useAtomCommand(threadEnvironment.loadEarlierHistory, { reportFailure: false });
  const ref = parseScopedThreadKey(ctx.routeThreadKey);
  const environmentId = ref?.environmentId;
  const threadId = ref?.threadId;
  const anchorsKey = row.deferredWorkItemIds?.join("\n") ?? "";
  const [failed, setFailed] = useState(false);
  const load = () => {
    if (!anchorsKey || environmentId === undefined || threadId === undefined) return;
    void Promise.all(
      anchorsKey
        .split("\n")
        .map((workAnchorId) => loadWork({ environmentId, input: { threadId, workAnchorId } })),
    ).then((results) =>
      setFailed(
        results.some((result) => result._tag === "Failure" || result.value._tag === "error"),
      ),
    );
  };
  const loadOnExpand = useEffectEvent(load);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Restored expanded folds load their deferred server history on mount.
  useEffect(() => {
    if (row.expanded && anchorsKey && environmentId && threadId) loadOnExpand();
  }, [row.expanded, anchorsKey, environmentId, threadId]);
  const error = anchorsKey && failed ? gt`Couldn't load work. Click to retry.` : null;
  const loading = ref !== null && row.expanded && anchorsKey !== "" && !failed;
  const toggle = () => {
    setFailed(false);
    if (error && row.expanded) load();
    else onToggle();
  };

  return { loading, error, toggle };
}

function WorkHistorySkeleton() {
  const gt = useGT();
  return (
    <div role="status" aria-label={gt`Loading work history`} className="space-y-2 px-1 pb-1 pt-3">
      {[0, 1, 2].map((index) => (
        <div key={index} className="flex items-center gap-2" aria-hidden="true">
          <Skeleton className="size-3 shrink-0" />
          <Skeleton
            shape="pill"
            className={index === 0 ? "h-2.5 w-2/5" : index === 1 ? "h-2.5 w-3/5" : "h-2.5 w-1/3"}
          />
        </div>
      ))}
    </div>
  );
}

function TurnFoldTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "turn-fold" }> }) {
  const ctx = use(TimelineRowCtx);
  const { loading, error, toggle } = useDeferredWorkLoading(row, () =>
    ctx.onToggleTurnFold(row.runId),
  );
  const { usageLimit, latestRunId, threadErrorMessage } = use(TimelineRowActivityCtx);
  const isLatestRun = latestRunId === row.runId;
  // One line says why the run failed: its error, unless the composer banner
  // already does, then the provider notice that carries the limit's reset.
  const failureMessage =
    row.failureMessage !== null && !(isLatestRun && row.failureMessage === threadErrorMessage)
      ? row.failureMessage
      : row.noticeMessage;
  const limit = row.ending === "limited" && usageLimit?.runId === row.runId ? usageLimit : null;
  const messages = useMessages();
  const wake = row.wake ? wakeText(describeWake(row.wake.item, messages), messages) : null;

  return (
    <div>
      <div className={WORKING_BAR_CLASS_NAME}>
        <WorkFoldToggle
          togglable={row.foldable}
          expanded={row.expanded}
          tone={
            row.ending === "failed" ? "error" : row.ending === "limited" ? "warning" : "neutral"
          }
          aria-busy={loading}
          onClick={toggle}
        >
          {row.ending === "failed" ? (
            <CircleAlertIcon aria-hidden className="size-3 shrink-0" />
          ) : null}
          {wake !== null ? (
            // Not started by a person: the wake that started it waits inside, first line.
            <SharedTooltipTrigger
              label={wake}
              render={<span data-turn-wake-mark className="inline-flex shrink-0 text-icon-muted" />}
            >
              <BellIcon aria-hidden className="size-3" />
            </SharedTooltipTrigger>
          ) : null}
          <span>
            {wake !== null ? <span className="sr-only">{`${wake}. `}</span> : null}
            {row.label}
            {error ? <span className="block text-error-foreground">{error}</span> : null}
          </span>
        </WorkFoldToggle>
        <span className="min-w-0 flex-1" />
        {limit?.resetAt ? (
          <TurnFoldUsageLimit limit={limit} timestampFormat={ctx.timestampFormat} />
        ) : null}
        {row.diff ? (
          <DiffStatBlocks additions={row.diff.additions} deletions={row.diff.deletions} />
        ) : null}
      </div>
      {loading ? <WorkHistorySkeleton /> : null}
      {row.ending === "stopped" ? (
        <p className="px-1 pt-2 text-body text-muted-foreground">
          {row.diff ? <T>Stopped by you. Changes so far are kept.</T> : <T>Stopped by you.</T>}
        </p>
      ) : row.ending === "limited" && row.resetAt ? (
        <TurnFoldRetryNotice
          message={failureMessage}
          resetAt={row.resetAt}
          timestampFormat={ctx.timestampFormat}
        />
      ) : failureMessage ? (
        <ReadableErrorBody message={failureMessage} className="px-1 pt-2" />
      ) : null}
    </div>
  );
}

function AttemptFoldTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "attempt-fold" }> }) {
  const ctx = use(TimelineRowCtx);
  const { loading, error, toggle } = useDeferredWorkLoading(row, () =>
    ctx.onToggleAttemptFold(row.attemptId),
  );
  const reasonId = useId();

  return (
    <div>
      <div
        className={cn(
          WORKING_BAR_CLASS_NAME,
          // The error line can outgrow a narrow lane: let the toggle wrap and the bar grow, caret in view.
          error &&
            "h-auto min-h-8 py-1 [&>button]:min-w-0 [&>button]:shrink [&>button]:whitespace-normal",
        )}
      >
        <WorkFoldToggle
          togglable
          expanded={row.expanded}
          data-superseded-attempt-id={row.attemptId}
          onClick={toggle}
          aria-busy={loading}
          aria-describedby={error ? undefined : reasonId}
        >
          <span>
            {row.label}
            {error ? <span className="block text-error-foreground">{error}</span> : null}
          </span>
        </WorkFoldToggle>
        {error ? null : (
          <span id={reasonId} className="text-meta text-muted-foreground">
            <T>Cut off by a steer</T>
          </span>
        )}
      </div>
      {loading ? <WorkHistorySkeleton /> : null}
    </div>
  );
}

const EMPTY_TIMELINE_SLASH_COMMANDS: ReadonlyArray<{ readonly name: string }> = [];
export type { TimelinePendingRequest, TimelineUsageLimit } from "./timelineRowContext";

function TurnFoldRetryNotice({
  message,
  resetAt,
  timestampFormat,
}: {
  message: string | null;
  resetAt: string;
  timestampFormat: TimestampFormat;
}) {
  const messages = useMessages();
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00Z`);
  const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const resetTime = formatUpcomingTimestamp(resetAt, timestampFormat, nowMs, timeZone, messages);
  const summary = message ? parseReadableError(message).summary : null;
  return (
    <p className="whitespace-pre-wrap break-words px-1 pt-2 text-body text-foreground select-text">
      {summary ? `${summary} ` : ""}
      <T>
        Retry after <Var>{resetTime}</Var> (<Var>{timeZone}</Var>).
      </T>
    </p>
  );
}

function TurnFoldUsageLimit({
  limit,
  timestampFormat,
}: {
  limit: TimelineUsageLimit;
  timestampFormat: TimestampFormat;
}) {
  const gt = useGT();
  const messages = useMessages();
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00Z`);
  const resetPassed = useDeadlinePassed(limit.resetAt === null ? null : Date.parse(limit.resetAt));
  if (!limit.resetAt || resetPassed || !(Date.parse(limit.resetAt) > nowMs)) return null;
  const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <>
      <span className="shrink-0 text-meta text-muted-foreground">
        <T>
          resumes{" "}
          <Var>
            {formatUpcomingTimestamp(limit.resetAt, timestampFormat, nowMs, timeZone, messages)}
          </Var>{" "}
          (<Var>{timeZone}</Var>)
        </T>
      </span>
      {limit.onToggleSnooze ? (
        <WorkingBarChip
          icon={<Clock3Icon aria-hidden />}
          aria-pressed={limit.snoozed}
          onClick={limit.onToggleSnooze}
        >
          {limit.snoozed
            ? gt({ context: "usage limit retry is snoozed" })`Snoozed`
            : gt({ context: "verb, snooze the usage limit retry" })`Snooze`}
        </WorkingBarChip>
      ) : null}
    </>
  );
}
