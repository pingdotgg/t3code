import { readAloudController } from "../../speech/readAloud";
import { setReadAloudRevealer } from "../../speech/readAloudHighlight";
import { readAloudSourceAt } from "../../speech/readAloudHighlight";
import { toastReadAloudError } from "./ReadAloudButton";
import { T, useGT, useLocale, useMessages, Var } from "gt-react";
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
import { AudioPreviewUnmountContext } from "../files/AudioPreview";
import { ThreadFindTimelineContext } from "./ThreadFindProvider";
import { MarkdownFindContext } from "./markdownFindContext";
import { ChatCanvasTimelineContext } from "./ChatCanvasContext";
import { WorkLogBlock } from "./WorkLog";
import { TimelinePendingApprovalRow } from "./TimelinePendingApprovalRow";
import type { WorktreeSetupSnapshot } from "@t3tools/contracts";
import {
  deriveTimelineMinimapItems,
  deriveTimelineMinimapRowIndices,
  type TimelineMinimapItem,
} from "./timelineMinimapItems";
import {
  type AssistantCitation,
  type EnvironmentId,
  type MessageId,
  type OrchestrationV2TurnItem,
  type RunAttemptId,
  type RuntimeRequestId,
  type ServerProviderSkill,
  type RunId,
  ThreadId,
} from "@t3tools/contracts";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { resolveWorkGroupScrollAnchor } from "@t3tools/client-runtime/work-log/scroll-anchor";
import type { WorkflowOpening } from "@t3tools/client-runtime/state/subagentRuntime";
import { msSinceLastComposerKeystroke } from "~/lib/composerTypingPriority";
import { observeResize } from "~/lib/observeResize";
import { preserveReadingPosition } from "~/lib/preserveReadingPosition";
import { useStableCallback } from "~/hooks/useStableCallback";
import { noteOptimisticNavigationInput } from "../optimisticThreadNavigation";

const NOOP_USE_ARTIFACT_TEMPLATE = () => {};
const EMPTY_PENDING_APPROVALS: ReadonlyArray<PendingApproval> = [];
const EMPTY_RESPONDING_REQUEST_IDS: TimelineRowSharedState["respondingRequestIds"] = [];

const NOOP_OPEN_ATTACHMENT = (_attachment: ChatFileAttachment) => {};

import { resolveChatListAnchoredEndSpace } from "@t3tools/shared/chatList";
import { observeVisibleAnimation } from "../../lib/visibleAnimation";
import {
  memo,
  startTransition,
  use,
  useContext,
  useLayoutEffect,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import {
  LegendList,
  type LegendListRef,
  type MaintainScrollAtEndOptions,
} from "@legendapp/list/react";
import { type PendingApproval, type TimelineEntry } from "../../session-logic";
import type { CodexArtifactTemplate } from "@t3tools/shared/codexArtifactTemplates";
import { type ChatFileAttachment, type TurnDiffSummary } from "../../types";
import {
  ArrowRightIcon,
  BotIcon,
  CircleAlertIcon,
  MessagesSquareIcon,
  Minimize2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
} from "lucide-react";
import { Skeleton } from "../ui/skeleton";
import { ExpandedImagePreview } from "./ExpandedImagePreview";
import {
  CHAT_TIMELINE_ANCHOR_OFFSET,
  readTimelinePosition,
  type RememberedTimelinePosition,
  rememberTimelinePosition,
} from "./timelineScrollAnchoring";
import { AssistantSelectionToolbar } from "./AssistantSelectionToolbar";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { type AssistantCitationRequest } from "./AssistantCitationSource";
import { useAssistantCitationTarget } from "./useAssistantCitationTarget";
import { worktreeSetupAgentStarted } from "@t3tools/client-runtime/worktree-setup";
import { resolveCitationPhase, type CitedHistory } from "./citationProcedure";
import {
  deriveMessagesTimelineRowsWithState,
  resolveTimelineIsAtEnd,
  resolveTimelineMinimapHasPersistentGutter,
  resolveTimelineMinimapCurrentIndex,
  isTimelineMinimapTurnVisible,
  resolveTimelineMinimapVisibleRange,
  resolveTimelineMinimapHitStrip,
  sameRowsInput,
  TIMELINE_MINIMAP_MIN_ITEMS,
  TIMELINE_MINIMAP_TARGET_OFFSET,
  timelineTurnFoldRunIdsByEntryId,
  timelineRowHistoryEndOrdinal,
  liveAnswerPreview,
  type MessagesTimelineRow,
  type MessagesTimelineRowsInput,
  type TimelineLatestRun,
} from "./MessagesTimeline.logic";
import { type ThreadFindMatch } from "./threadFind";
import { useThreadFindNavigation } from "./useThreadFindNavigation";
import { TooltipProvider, TooltipScrollDismissArea } from "../ui/tooltip";
import { WorktreeSetupCard } from "./WorktreeSetupCard";
import { useOpenPrLink } from "~/lib/openPullRequestLink";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";
import { type TimestampFormat } from "@t3tools/contracts/settings";
import { type HandoffTimelineRun } from "./V2LifecycleRow";
import { TimelineSystemDivider } from "./TimelineSystemDivider";

import { forwardWheelToTimeline } from "./timelineMinimapWheel";
import { TimelineMinimap } from "./TimelineMinimap";
import {
  type TimelineRowSharedState,
  type TimelineRowActivityState,
  TimelineRowCtx,
  TimelineRowActivityCtx,
  type WorkGroupViewState,
  type TimelineRow,
} from "./timelineRowContext";
import { McpServerIconsProvider } from "./McpServerIconsContext";
import { TimelineRowTimestamp, ActivityShimmerOverlay } from "./TimelineRowParts";
import {
  WorkGroupSection,
  WorkingTimelineRow,
  ThinkingTimelineRow,
  LiveWorkEntryTimelineRow,
  WorkGroupToggleTimelineRow,
} from "./TimelineWorkGroupRows";
import { ViewedImagesTimelineRow } from "./TimelineWorkEntryRow";
import { UserMessageRow } from "./TimelineUserMessageRow";
import {
  AssistantTimelineRow,
  AssistantMetaTimelineRow,
  ProposedPlanTimelineRow,
  HtmlRenderTimelineRow,
  SentMessageTimelineRow,
  McpAppTimelineRow,
} from "./TimelineAssistantRows";
import { V2EventTimelineRow } from "./TimelineV2EventRow";
import { startTimelinePositionRestore } from "./useTimelinePositionRestore";
import {
  attachTimelineViewport,
  nextListOpening,
  type TimelineListOpening,
  type TimelineViewport,
} from "./timelineViewport";
import { useThreadFindPositionReader } from "./useThreadFindPositionReader";
import { ThreadActivityAnnouncer } from "./ThreadActivityAnnouncer";
import { registerRendererPreCompactCleanupListener } from "../../lib/rendererIdleHeapCompaction";
import { useIncrementalTimelineRows, useStableHandoffRuns, useStableRows } from "./useTimelineRows";
import { useClientSettings } from "../../hooks/useSettings";
import { useAtomValue } from "@effect/atom-react";
import { serverEnvironment } from "../../state/server";
import type { TimelineLiveFollowSubscription } from "./useTimelineFollow";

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
    // Avoid a synchronous offsetHeight forced layout on mount when ResizeObserver reports borderBoxSize.
    let height: number | null = typeof ResizeObserver === "undefined" ? content.offsetHeight : null;
    return observeResize(
      content,
      (entries) => {
        const observed = entries[0]?.borderBoxSize?.[0]?.blockSize;
        const next =
          typeof observed === "number" && Number.isFinite(observed)
            ? observed
            : content.offsetHeight;
        if (height !== null && next > height) onGrow();
        height = next;
      },
      { flush: false },
    );
  }, [onGrow]);
  return (
    <div>
      <div ref={contentRef}>{children}</div>
      <div className="relative min-h-4 overflow-clip">
        {status === null ? null : (
          <div className="pointer-events-none absolute inset-x-0 top-0">{status}</div>
        )}
        <div aria-hidden style={{ height: composerInset }} />
        <div aria-hidden className="h-3 sm:h-4" />
      </div>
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
// While restoring a thread switch at the bottom, skip LegendList's Commit #1 dataChange scroll
// (startTimelinePositionRestore handles it) while keeping itemLayout/layout pinning active as
// newly mounted rows measure.
const TIMELINE_MAINTAIN_SCROLL_AT_END_RESTORING = {
  ...TIMELINE_MAINTAIN_SCROLL_AT_END,
  on: {
    ...TIMELINE_MAINTAIN_SCROLL_AT_END.on,
    dataChange: false,
  },
} as const satisfies MaintainScrollAtEndOptions;
const EMPTY_RUN_IDS: ReadonlySet<RunId> = new Set();
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const EMPTY_REQUEST_IDS: ReadonlySet<RuntimeRequestId> = new Set();
const EMPTY_ATTEMPT_IDS: ReadonlySet<RunAttemptId> = new Set();
const EMPTY_AUDIO_ROWS: ReadonlyMap<HTMLAudioElement, string> = new Map();
const EMPTY_PENDING_APPROVALS_MAP: ReadonlyMap<RuntimeRequestId, PendingApproval> = new Map();
const EMPTY_TIMELINE_ENTRIES: ReadonlyArray<TimelineEntry> = [];
const EMPTY_TURN_DIFF_SUMMARIES: ReadonlyArray<TurnDiffSummary> = [];
const EMPTY_HANDOFF_RUNS: ReadonlyArray<HandoffTimelineRun> = [];
const EMPTY_MINIMAP_ITEMS: ReadonlyArray<TimelineMinimapItem> = [];
const EMPTY_MINIMAP_ROW_INDICES: ReadonlyArray<number> = [];
const EMPTY_GAP_SEAMS_BY_ROW: ReadonlyMap<string | null, ReadonlyArray<string>> = new Map();
const NOOP_FOLLOW_SUBSCRIBE = () => () => {};
const RETURN_TRUE = () => true;
// Tail-first Frame 0 rendering keeps very long bottom-anchored threads under one frame budget
// while leaving medium threads (<= 160 entries) on the immediate full-list path.
const INITIAL_TAIL_WINDOW_THRESHOLD = 160;
const INITIAL_TAIL_WINDOW_MIN_ENTRIES = 48;
const INITIAL_TAIL_WINDOW_MAX_ENTRIES = 64;
const INITIAL_TAIL_WINDOW_SCROLL_STEP = 256;
const INITIAL_TAIL_WINDOW_IDLE_STEP = 160;
const INITIAL_TAIL_WHEEL_PAUSE_MS = 850;
const INITIAL_TAIL_IDLE_INITIAL_DELAY_MS = 180;
const INITIAL_TAIL_IDLE_STEP_DELAY_MS = 50;
const INITIAL_TAIL_SCROLL_EXPAND_COOLDOWN_MS = 60;
const INITIAL_TAIL_TOP_IMMEDIATE_EXPAND_PX = 200;
const INITIAL_TAIL_TOP_PREFETCH_PX = 900;
const INITIAL_TAIL_NOOP_CACHE_KEY = "\u0000initial-tail-noop";
const MAX_FULL_TIMELINE_ROWS_CACHE = 4;
const PRE_COMPACT_FULL_TIMELINE_ROWS_CACHE = 2;

const fullTimelineRowsCache = new Map<
  string,
  { readonly input: MessagesTimelineRowsInput; readonly rows: MessagesTimelineRow[] }
>();

registerRendererPreCompactCleanupListener(() => {
  while (fullTimelineRowsCache.size > PRE_COMPACT_FULL_TIMELINE_ROWS_CACHE) {
    const oldest = fullTimelineRowsCache.keys().next().value;
    if (oldest === undefined) break;
    fullTimelineRowsCache.delete(oldest);
  }
});

function peekFullTimelineRowsCache(
  key: string,
  input: MessagesTimelineRowsInput,
): { readonly input: MessagesTimelineRowsInput; readonly rows: MessagesTimelineRow[] } | null {
  const cached = fullTimelineRowsCache.get(key);
  if (cached !== undefined && sameRowsInput(cached.input, input)) {
    return cached;
  }
  return null;
}

function rememberFullTimelineRowsCache(
  key: string,
  input: MessagesTimelineRowsInput,
  rows: MessagesTimelineRow[],
): void {
  fullTimelineRowsCache.delete(key);
  fullTimelineRowsCache.set(key, { input, rows });
  if (fullTimelineRowsCache.size > MAX_FULL_TIMELINE_ROWS_CACHE) {
    const oldest = fullTimelineRowsCache.keys().next().value;
    if (oldest !== undefined) fullTimelineRowsCache.delete(oldest);
  }
}
const INITIAL_TAIL_NOOP_ROWS_INPUT: MessagesTimelineRowsInput = {
  timelineEntries: EMPTY_TIMELINE_ENTRIES,
  pendingApprovalRequestIds: EMPTY_REQUEST_IDS,
  latestRun: null,
  runningRunId: null,
  expandedRunIds: EMPTY_RUN_IDS,
  expandedAttemptIds: EMPTY_ATTEMPT_IDS,
  expandedWorkGroupIds: EMPTY_STRING_SET,
  isWorking: false,
  runlessWorkActive: false,
  activeTurnStartedAt: null,
  turnDiffSummaries: EMPTY_TURN_DIFF_SUMMARIES,
  supportsConversationRollback: false,
  threadStartCheckpointAvailable: false,
  historyGaps: undefined,
  availableRevertTurnCounts: undefined,
  worktreeSetup: null,
  toolCallVisibility: "showAll",
  revealedMessageId: null,
};

function sliceInitialTailEntries(
  entries: ReadonlyArray<TimelineEntry>,
  minEntries = INITIAL_TAIL_WINDOW_MIN_ENTRIES,
): ReadonlyArray<TimelineEntry> {
  if (entries.length <= minEntries) return entries;
  const maxEntries =
    minEntries + (INITIAL_TAIL_WINDOW_MAX_ENTRIES - INITIAL_TAIL_WINDOW_MIN_ENTRIES);
  const startMax = Math.max(0, entries.length - minEntries);
  const startMin = Math.max(0, entries.length - maxEntries);
  for (let index = startMax; index >= startMin; index -= 1) {
    const entry = entries[index];
    if (entry?.kind === "message" && entry.message.role === "user") {
      return entries.slice(index);
    }
  }
  return entries.slice(startMax);
}

function sliceCachedTailRows(
  fullRows: ReadonlyArray<MessagesTimelineRow>,
  minRows = INITIAL_TAIL_WINDOW_MIN_ENTRIES,
): MessagesTimelineRow[] {
  if (fullRows.length <= minRows) return fullRows.slice();
  const maxRows = minRows + (INITIAL_TAIL_WINDOW_MAX_ENTRIES - INITIAL_TAIL_WINDOW_MIN_ENTRIES);
  const startMax = Math.max(0, fullRows.length - minRows);
  const startMin = Math.max(0, fullRows.length - maxRows);
  for (let index = startMax; index >= startMin; index -= 1) {
    const row = fullRows[index];
    if (row?.kind === "message" && row.message.role === "user") {
      return fullRows.slice(index);
    }
  }
  return fullRows.slice(startMax);
}

type TimelineMinimapProps = ComponentProps<typeof TimelineMinimap>;

interface TimelineMinimapSnapshot {
  readonly hasPersistentGutter: boolean;
  readonly hitStrip: TimelineMinimapProps["hitStrip"];
  readonly currentIndex: number | null;
  readonly atEnd: boolean;
}

interface TimelineMinimapStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => TimelineMinimapSnapshot;
  readonly update: (patch: Partial<TimelineMinimapSnapshot>) => void;
}

function createTimelineMinimapStore(): TimelineMinimapStore {
  let snapshot: TimelineMinimapSnapshot = {
    hasPersistentGutter: false,
    hitStrip: { left: 0, width: 0 },
    currentIndex: null,
    atEnd: false,
  };
  const listeners = new Set<() => void>();
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    update: (patch) => {
      const hasPersistentGutter = patch.hasPersistentGutter ?? snapshot.hasPersistentGutter;
      const hitStrip =
        patch.hitStrip &&
        (patch.hitStrip.left !== snapshot.hitStrip.left ||
          patch.hitStrip.width !== snapshot.hitStrip.width)
          ? patch.hitStrip
          : snapshot.hitStrip;
      const currentIndex =
        patch.currentIndex !== undefined ? patch.currentIndex : snapshot.currentIndex;
      const atEnd = patch.atEnd ?? snapshot.atEnd;
      if (
        hasPersistentGutter === snapshot.hasPersistentGutter &&
        hitStrip === snapshot.hitStrip &&
        currentIndex === snapshot.currentIndex &&
        atEnd === snapshot.atEnd
      ) {
        return;
      }
      snapshot = { hasPersistentGutter, hitStrip, currentIndex, atEnd };
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

const ConnectedTimelineMinimap = memo(function ConnectedTimelineMinimap({
  store,
  items,
  stripMap,
  onWheel,
  onSelect,
}: {
  readonly store: TimelineMinimapStore;
  readonly items: TimelineMinimapProps["items"];
  readonly stripMap: TimelineMinimapProps["stripMap"];
  readonly onWheel: TimelineMinimapProps["onWheel"];
  readonly onSelect: TimelineMinimapProps["onSelect"];
}) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  return (
    <TimelineMinimap
      items={items}
      hasPersistentGutter={snapshot.hasPersistentGutter}
      hitStrip={snapshot.hitStrip}
      currentIndex={snapshot.currentIndex}
      atEnd={snapshot.atEnd}
      stripMap={stripMap}
      onWheel={onWheel}
      onSelect={onSelect}
    />
  );
});

interface TimelineInstanceCache {
  positionedVisitToken: number;
  settledVisitToken: number;
  fullListVisitToken: number;
}

const timelineInstanceCache = new WeakMap<object, TimelineInstanceCache>();
function markTimelineInstanceSettled(slot: object, token: number): void {
  const cached = timelineInstanceCache.get(slot);
  if (cached !== undefined) {
    cached.settledVisitToken = token;
  }
}

function markTimelineInstanceFullList(slot: object, token: number): void {
  const cached = timelineInstanceCache.get(slot);
  if (cached !== undefined) {
    cached.fullListVisitToken = token;
  }
}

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
  heldApprovalRequestIds?: ReadonlySet<string> | undefined;
  respondingRequestIds?: TimelineRowSharedState["respondingRequestIds"];
  canOperateThread?: boolean;
  onRespondToApproval?: TimelineRowSharedState["onRespondToApproval"];
  citationRequest?: AssistantCitationRequest | null;
  citationHistory?: CitedHistory;
  onCiteAssistantText?: (
    citation: AssistantCitation,
    sourceAnchor: AssistantCitationSourceAnchor,
  ) => boolean;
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
  footer?: ReactNode;
  /** A transient line in the timeline's existing end padding. */
  footerStatus?: ReactNode;

  listRef: React.RefObject<LegendListRef | null>;
  timelineEntries: ReadonlyArray<TimelineEntry>;
  latestRun: TimelineLatestRun | null;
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
  runs: ReadonlyArray<HandoffTimelineRun>;
  anchorMessageId: MessageId | null;
  onAnchorReady: (messageId: MessageId, anchorIndex: number) => void;
  onAnchorSizeChanged: (messageId: MessageId, size: number) => void;
  contentInsetEndAdjustment: number;
  onIsAtEndChange: (isAtEnd: boolean) => void;
  /** Disable while reading history to prevent LegendList re-pinning near the bottom. */
  liveFollowEnabled: boolean;
  /** Optional external subscription so follow flips update only the timeline, not ChatView. */
  liveFollowSubscription?: TimelineLiveFollowSubscription | undefined;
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
  const screenReaderAnnouncements = useClientSettings(
    (settings) => settings.screenReaderAnnouncements,
  );
  const windowsHost =
    useAtomValue(serverEnvironment.configValueAtom(props.activeThreadEnvironmentId))?.environment
      .platform.os === "windows";
  const listIdentityKey = props.displayThreadKey ?? props.routeThreadKey;
  const announceTurnStatus = props.announceTurnStatus ?? true;
  // Mounted across empty and filled timelines so a thread's first turn starts from a baseline.
  const activityAnnouncer = (
    <ThreadActivityAnnouncer
      threadKey={announceTurnStatus ? listIdentityKey : null}
      status={props.awaitingUser ?? (props.isWorking ? "working" : "idle")}
      requestId={props.awaitingRequestId ?? null}
      runId={props.announcedRun?.runId ?? null}
      runStatus={props.announcedRun?.status ?? null}
      detailBehind={props.detailBehindShell ?? false}
      level={screenReaderAnnouncements}
      entries={
        screenReaderAnnouncements === "status" ? EMPTY_TIMELINE_ENTRIES : props.timelineEntries
      }
      workspaceRoot={props.workspaceRoot}
      windowsHost={windowsHost}
    />
  );
  const isGuaranteedEmpty =
    props.timelineEntries.length === 0 &&
    !props.isWorking &&
    !props.runlessWorkActive &&
    !props.isCompacting &&
    props.awaitingUser == null &&
    !props.isPreparingWorktree &&
    props.worktreeSetup == null &&
    (props.pendingApprovals?.length ?? 0) === 0 &&
    props.parentThreadLink == null &&
    props.historyControls === undefined &&
    props.footer == null &&
    props.citationRequest == null;
  if (isGuaranteedEmpty) {
    const hideEmptyPlaceholder = props.hideEmptyPlaceholder ?? false;
    const footerStatus = props.footerStatus ?? null;
    return (
      <>
        {activityAnnouncer}
        <div
          className="relative flex h-full min-h-0 items-center justify-center ps-(--chat-lane-inset-start) pe-(--chat-lane-inset-end)"
          data-timeline-loading={hideEmptyPlaceholder ? "true" : undefined}
          style={{ paddingBottom: hideEmptyPlaceholder ? undefined : props.emptyPlaceholderInset }}
        >
          {footerStatus === null ? null : (
            <div className="chat-composer-lane pointer-events-none absolute inset-x-0 top-0">
              {props.topFadeEnabled ? TIMELINE_LIST_FADE_HEADER : TIMELINE_LIST_HEADER}
              {footerStatus}
            </div>
          )}
          {hideEmptyPlaceholder ? null : (
            <p className="text-sm text-muted-foreground">
              <T>Send a message to start the conversation.</T>
            </p>
          )}
        </div>
      </>
    );
  }
  return (
    <>
      {activityAnnouncer}
      <McpServerIconsProvider environmentId={props.activeThreadEnvironmentId}>
        <ConversationTimeline
          {...props}
          {...find}
          liveFollowEnabled={!findOpen && props.liveFollowEnabled}
        />
      </McpServerIconsProvider>
    </>
  );
}

const ConversationTimeline = memo(function ConversationTimeline({
  pendingApprovals = EMPTY_PENDING_APPROVALS,
  heldApprovalRequestIds,
  respondingRequestIds = EMPTY_RESPONDING_REQUEST_IDS,
  canOperateThread = false,
  onRespondToApproval,
  citationRequest = null,
  citationHistory = CITED_HISTORY_LOADING,
  onCiteAssistantText,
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
  listRef,
  timelineEntries,
  findOpen = false,
  findExpanded = false,
  findQuery = "",
  activeFindMatch = null,
  findNavigationId = 0,
  latestRun,
  runningRunId = null,
  turnDiffSummaries,
  routeThreadKey,
  displayThreadKey,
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
  runs: runsProp,
  anchorMessageId,
  onAnchorReady,
  onAnchorSizeChanged,
  contentInsetEndAdjustment: composerInsetEnd,
  onIsAtEndChange,
  liveFollowEnabled: liveFollowEnabledProp,
  liveFollowSubscription,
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
  const locale = useLocale();
  const resolveTimelineMessages = useMessages();
  const subscribedLiveFollow = useSyncExternalStore(
    liveFollowSubscription ? liveFollowSubscription.subscribe : NOOP_FOLLOW_SUBSCRIBE,
    liveFollowSubscription ? liveFollowSubscription.getLiveFollow : RETURN_TRUE,
  );
  const liveFollowEnabled =
    !findOpen && (liveFollowSubscription ? subscribedLiveFollow : liveFollowEnabledProp);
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
    visitToken: 1,
    findOpenAtOpening: findOpen,
  }));
  const [observedLatestRunState, setObservedLatestRunState] = useState(() => ({
    identity: listIdentityKey,
    runId: latestRun?.runId,
    status: latestRun?.status,
  }));
  const [listOpeningState, setListOpeningState] = useState<TimelineListOpening>({
    mounted: false,
  });
  let activeListState = listState;
  if (listState.identity !== listIdentityKey) {
    activeListState = {
      ...timelineListStateFor(listIdentityKey),
      visitToken: listState.visitToken + 1,
      findOpenAtOpening: findOpen,
    };
    setListState(activeListState);
    setObservedLatestRunState({
      identity: listIdentityKey,
      runId: latestRun?.runId,
      status: latestRun?.status,
    });
  }
  const [instanceSlot] = useState(() => ({}));
  let instanceCache = timelineInstanceCache.get(instanceSlot);
  if (instanceCache === undefined) {
    instanceCache = {
      positionedVisitToken:
        activeListState.rememberedPosition?.atEnd === false || activeListState.findOpenAtOpening
          ? 0
          : 1,
      settledVisitToken: 0,
      fullListVisitToken: 0,
    };
    timelineInstanceCache.set(instanceSlot, instanceCache);
  }
  const { visitToken, rememberedPosition, workGroupViewState, findOpenAtOpening } = activeListState;
  const initialExpandedRunIds = rememberedPosition?.disclosures?.runs ?? EMPTY_RUN_IDS;
  const initialExpandedWorkGroupIds =
    rememberedPosition?.disclosures?.workGroups ?? EMPTY_STRING_SET;
  const initialExpandedAttemptIds = rememberedPosition?.disclosures?.attempts ?? EMPTY_ATTEMPT_IDS;
  const [disclosureState, setDisclosureState] = useState<{
    readonly visitToken: number;
    readonly runs: ReadonlySet<RunId>;
    readonly workGroups: ReadonlySet<string>;
    readonly attempts: ReadonlySet<RunAttemptId>;
  }>(() => ({
    visitToken,
    runs: initialExpandedRunIds,
    workGroups: initialExpandedWorkGroupIds,
    attempts: initialExpandedAttemptIds,
  }));
  const activeDisclosures =
    disclosureState.visitToken === visitToken
      ? disclosureState
      : {
          visitToken,
          runs: initialExpandedRunIds,
          workGroups: initialExpandedWorkGroupIds,
          attempts: initialExpandedAttemptIds,
        };
  const paintedExpandedRunIds = activeDisclosures.runs;
  const paintedExpandedWorkGroupIds = activeDisclosures.workGroups;
  const paintedExpandedAttemptIds = activeDisclosures.attempts;
  const updateExpandedRunIds = (updater: (existing: ReadonlySet<RunId>) => ReadonlySet<RunId>) => {
    setDisclosureState((current) => {
      const base =
        current.visitToken === visitToken
          ? current
          : {
              visitToken,
              runs: initialExpandedRunIds,
              workGroups: initialExpandedWorkGroupIds,
              attempts: initialExpandedAttemptIds,
            };
      const next = updater(base.runs);
      return next === base.runs && current.visitToken === visitToken
        ? current
        : { ...base, runs: next };
    });
  };
  const updateExpandedWorkGroupIds = (
    updater: (existing: ReadonlySet<string>) => ReadonlySet<string>,
  ) => {
    setDisclosureState((current) => {
      const base =
        current.visitToken === visitToken
          ? current
          : {
              visitToken,
              runs: initialExpandedRunIds,
              workGroups: initialExpandedWorkGroupIds,
              attempts: initialExpandedAttemptIds,
            };
      const next = updater(base.workGroups);
      return next === base.workGroups && current.visitToken === visitToken
        ? current
        : { ...base, workGroups: next };
    });
  };
  const updateExpandedAttemptIds = (
    updater: (existing: ReadonlySet<RunAttemptId>) => ReadonlySet<RunAttemptId>,
  ) => {
    setDisclosureState((current) => {
      const base =
        current.visitToken === visitToken
          ? current
          : {
              visitToken,
              runs: initialExpandedRunIds,
              workGroups: initialExpandedWorkGroupIds,
              attempts: initialExpandedAttemptIds,
            };
      const next = updater(base.attempts);
      return next === base.attempts && current.visitToken === visitToken
        ? current
        : { ...base, attempts: next };
    });
  };
  // A list that opens on a thread with find open takes the opening step below,
  // so the restore runs and releases follow once for find.
  const [positionedVisitToken, setPositionedVisitToken] = useState<number>(() =>
    rememberedPosition?.atEnd === false || findOpen ? 0 : visitToken,
  );
  const restoringThreadPosition = positionedVisitToken !== visitToken;
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const [settledVisitToken, setSettledVisitToken] = useState<number>(0);
  const isSettlingList =
    settledVisitToken !== visitToken && instanceCache.settledVisitToken !== visitToken;
  const [playingAudioState, setPlayingAudioState] = useState<{
    readonly visitToken: number;
    readonly rows: ReadonlyMap<HTMLAudioElement, string>;
  }>(() => ({ visitToken, rows: EMPTY_AUDIO_ROWS }));
  const playingAudioRows =
    playingAudioState.visitToken === visitToken ? playingAudioState.rows : EMPTY_AUDIO_ROWS;
  // A viewer pinned in another thread must not keep live follow off here,
  // nor when that thread comes back.
  const [fullscreenAppState, setFullscreenAppState] = useState<{
    readonly visitToken: number;
    readonly rowId: string | null;
  }>(() => ({ visitToken, rowId: null }));
  const fullscreenAppRowId =
    fullscreenAppState.visitToken === visitToken ? fullscreenAppState.rowId : null;
  const citationThreadRef = parseScopedThreadKey(routeThreadKey);
  const openPullRequest = useOpenPrLink(citationThreadRef ?? undefined);
  const [minimapStripMap] = useState(() => new Map<string, HTMLSpanElement>());
  const normalizedFindQuery = findQuery.trim();
  const findActive = findExpanded;

  const preserveDisclosurePosition = (anchorKey: string, pauseLiveFollow = false) => {
    const list = listRef.current;
    if (!list || (!pauseLiveFollow && isWorking && list.getState().isFollowingEnd)) return;
    list.cancelScroll();
    list.anchorVisibleContent({ key: anchorKey });
  };

  // Turn and attempt folds reveal later rows rather than growing their own row.
  const onToggleTurnFold = (runId: RunId) => {
    preserveDisclosurePosition(`turn-fold:${runId}`);
    updateExpandedRunIds((existing) => {
      const next = new Set(existing);
      if (next.has(runId)) {
        next.delete(runId);
      } else {
        next.add(runId);
      }
      return next;
    });
  };
  const onToggleWorkGroup = (groupId: string, anchorKey: string) => {
    preserveDisclosurePosition(anchorKey, true);
    updateExpandedWorkGroupIds((existing) => {
      const next = new Set(existing);
      if (next.has(groupId)) {
        next.delete(groupId);
      } else {
        next.add(groupId);
      }
      return next;
    });
  };
  const onToggleAttemptFold = (attemptId: RunAttemptId) => {
    preserveDisclosurePosition(`attempt-fold:${attemptId}`);
    updateExpandedAttemptIds((existing) => {
      const next = new Set(existing);
      if (next.has(attemptId)) {
        next.delete(attemptId);
      } else {
        next.add(attemptId);
      }
      return next;
    });
  };

  // An interrupted run opens its fold; a newer run closes the previous run's.
  if (
    observedLatestRunState.identity === listIdentityKey &&
    (observedLatestRunState.runId !== latestRun?.runId ||
      observedLatestRunState.status !== latestRun?.status)
  ) {
    const previousRunId = observedLatestRunState.runId;
    const previousStatus = observedLatestRunState.status;
    setObservedLatestRunState({
      identity: listIdentityKey,
      runId: latestRun?.runId,
      status: latestRun?.status,
    });
    if (latestRun && previousRunId !== undefined) {
      if (latestRun.runId === previousRunId) {
        if (previousStatus === "running" && latestRun.status === "interrupted") {
          updateExpandedRunIds((existing) =>
            existing.has(latestRun.runId) ? existing : new Set(existing).add(latestRun.runId),
          );
        }
      } else {
        updateExpandedRunIds((existing) => {
          if (!existing.has(previousRunId)) return existing;
          const next = new Set(existing);
          next.delete(previousRunId);
          return next;
        });
      }
    }
  }

  const preferredToolCallVisibility = useClientSettings((settings) => settings.toolCallVisibility);
  const toolCallVisibility =
    findActive && preferredToolCallVisibility === "zen" ? "hideAll" : preferredToolCallVisibility;
  const revealedMessageId = citationRequest?.citation.messageId ?? null;
  // Imported turns and post-steer work fold under synthetic keys, not the entries' run ids.
  const findFoldRunIds = findActive
    ? timelineTurnFoldRunIdsByEntryId({
        timelineEntries,
        latestRun,
        runningRunId,
        isWorking,
        runlessWorkActive,
        toolCallVisibility,
        revealedMessageId,
      })
    : null;
  const activeFindRunId =
    findActive && activeFindMatch ? findFoldRunIds?.get(activeFindMatch.entryId) : undefined;
  const [expandedFindRunId, setExpandedFindRunId] = useState<RunId | undefined>();
  if (expandedFindRunId !== activeFindRunId) {
    setExpandedFindRunId(activeFindRunId);
    if (activeFindRunId) {
      updateExpandedRunIds((previous) =>
        previous.has(activeFindRunId) ? previous : new Set(previous).add(activeFindRunId),
      );
    }
  }
  // A cited response folded inside a turn opens its fold once per activation;
  // the user can fold it again. Only a citation that can still land opens one.
  // The marker stops the O(entries) fold lookup once the entry is found, since
  // the href stays in the URL after the citation settles.
  const [citationExpandedFor, setCitationExpandedFor] = useState<string | null>(null);
  // Back/Forward can restore an earlier activation key, so the marker clears
  // between activations and a revisit opens the fold again.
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
    const citedRunId = (
      findFoldRunIds ??
      timelineTurnFoldRunIdsByEntryId({
        timelineEntries,
        latestRun,
        runningRunId,
        isWorking,
        runlessWorkActive,
        toolCallVisibility,
        revealedMessageId,
      })
    ).get(citedEntry.id);
    setCitationExpandedFor(citationRequest.key);
    if (citedRunId) {
      updateExpandedRunIds((previous) =>
        previous.has(citedRunId) ? previous : new Set(previous).add(citedRunId),
      );
    }
    const citedAttempt = citedEntry.attempt;
    if (citedAttempt?.status === "superseded") {
      updateExpandedAttemptIds((previous) =>
        previous.has(citedAttempt.id) ? previous : new Set(previous).add(citedAttempt.id),
      );
    }
  }
  const visibleExpandedRunIds =
    !activeFindRunId || paintedExpandedRunIds.has(activeFindRunId)
      ? paintedExpandedRunIds
      : new Set(paintedExpandedRunIds).add(activeFindRunId);

  const activeFindAttemptId = activeFindMatch
    ? timelineEntries.find((entry) => entry.id === activeFindMatch.entryId)?.attempt?.id
    : undefined;
  const [expandedFindAttemptId, setExpandedFindAttemptId] = useState<RunAttemptId | undefined>();
  if (expandedFindAttemptId !== activeFindAttemptId) {
    setExpandedFindAttemptId(activeFindAttemptId);
    if (activeFindAttemptId) {
      updateExpandedAttemptIds((previous) =>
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
      ? EMPTY_REQUEST_IDS
      : new Set(
          pendingApprovals.filter(isVisiblePendingApproval).map((approval) => approval.requestId),
        );
  const [tailWindowState, setTailWindowState] = useState<{
    readonly visitToken: number;
    readonly entryCount: number;
    readonly unit: "entries" | "rows";
    readonly expanded: boolean;
  }>({
    visitToken: 0,
    entryCount: INITIAL_TAIL_WINDOW_MIN_ENTRIES,
    unit: "entries",
    expanded: false,
  });
  const tailWindowEligible =
    timelineEntries.length > INITIAL_TAIL_WINDOW_THRESHOLD &&
    rememberedPosition?.atEnd !== false &&
    !findOpen &&
    !findActive &&
    citationRequest === null &&
    anchorMessageId === null &&
    !historyControls?.gaps?.length &&
    pendingApprovalRequestIds.size === 0 &&
    !isCompacting;
  const fullRowsInput: MessagesTimelineRowsInput = {
    timelineEntries,
    pendingApprovalRequestIds,
    latestRun,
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
  };
  const fullRowsIdentity = `${listIdentityKey}\0${workspaceRoot ?? ""}`;
  const fullRowsCacheKey = `${fullRowsIdentity}\0${locale}`;
  const cachedFullRows = peekFullTimelineRowsCache(fullRowsCacheKey, fullRowsInput);
  // A cached long thread whose folded rows fit within the threshold (e.g., a single-run
  // 2,000-entry thread folded to a few rows) skips tail-window slicing and expansion entirely.
  const cachedFullRowsFitWithoutTail =
    cachedFullRows !== null && cachedFullRows.rows.length <= INITIAL_TAIL_WINDOW_THRESHOLD;
  const tailWindowUnit: "entries" | "rows" = cachedFullRows !== null ? "rows" : "entries";
  const tailWindowTargetCount =
    cachedFullRows !== null ? cachedFullRows.rows.length : timelineEntries.length;
  const sameVisitTailState = tailWindowState.visitToken === visitToken ? tailWindowState : null;
  // If cachedFullRows is evicted or invalidated mid-expansion, finish expanding rather than
  // reinterpreting a row count against the larger entry count and shrinking backward.
  const tailWindowExpanded =
    instanceCache.fullListVisitToken === visitToken ||
    (sameVisitTailState !== null &&
      (sameVisitTailState.expanded || sameVisitTailState.unit !== tailWindowUnit));
  const activeTailEntryCount =
    sameVisitTailState !== null && sameVisitTailState.unit === tailWindowUnit
      ? sameVisitTailState.entryCount
      : INITIAL_TAIL_WINDOW_MIN_ENTRIES;
  const useInitialTailWindow =
    tailWindowEligible &&
    !cachedFullRowsFitWithoutTail &&
    !tailWindowExpanded &&
    activeTailEntryCount < tailWindowTargetCount;
  const bypassIncrementalRows = useInitialTailWindow || cachedFullRows !== null;
  const fullRawRows = useIncrementalTimelineRows(
    bypassIncrementalRows ? INITIAL_TAIL_NOOP_CACHE_KEY : fullRowsIdentity,
    bypassIncrementalRows ? INITIAL_TAIL_NOOP_ROWS_INPUT : fullRowsInput,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates or promotes the full derived timeline rows in the module LRU cache only after commit
  useLayoutEffect(() => {
    if (cachedFullRows !== null) {
      rememberFullTimelineRowsCache(fullRowsCacheKey, cachedFullRows.input, cachedFullRows.rows);
    } else if (!useInitialTailWindow) {
      rememberFullTimelineRowsCache(fullRowsCacheKey, fullRowsInput, fullRawRows);
    }
  }, [cachedFullRows, fullRawRows, fullRowsCacheKey, fullRowsInput, useInitialTailWindow]);
  const rawRows = useInitialTailWindow
    ? cachedFullRows !== null
      ? sliceCachedTailRows(cachedFullRows.rows, activeTailEntryCount)
      : (() => {
          const slicedEntries = sliceInitialTailEntries(timelineEntries, activeTailEntryCount);
          return deriveMessagesTimelineRowsWithState(
            {
              ...fullRowsInput,
              timelineEntries: slicedEntries,
              ...(slicedEntries.length < timelineEntries.length
                ? { threadStartCheckpointAvailable: false }
                : {}),
            },
            null,
            resolveTimelineMessages,
          ).rows;
        })()
    : cachedFullRows !== null
      ? cachedFullRows.rows
      : fullRawRows;
  const rows = useStableRows(rawRows, listIdentityKey);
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
  const matchedApprovalRequestIds = new Set<string>();
  for (const row of pendingApprovalRequestIds.size > 0 ? rows : []) {
    const entries =
      row.kind === "work" ? row.groupedEntries : row.kind === "work-live" ? [row.entry] : [];
    for (const entry of entries) {
      const item = entry.projectedItem?.item;
      if (item?.type === "approval_request") matchedApprovalRequestIds.add(item.requestId);
    }
  }
  const unmatchedPendingApprovals =
    pendingApprovals.length === 0
      ? EMPTY_PENDING_APPROVALS
      : pendingApprovals.filter(
          (approval) =>
            isVisiblePendingApproval(approval) &&
            !matchedApprovalRequestIds.has(approval.requestId),
        );
  // Run status/timestamps change per stream event; keep them out of shared row context.
  const runs = useStableHandoffRuns(
    useInitialTailWindow && !rows.some((row) => row.kind === "event")
      ? EMPTY_HANDOFF_RUNS
      : runsProp,
  );
  const minimapSourceRows = useInitialTailWindow ? (cachedFullRows?.rows ?? rows) : rows;
  const tailRowOffset =
    useInitialTailWindow && cachedFullRows !== null
      ? Math.max(0, cachedFullRows.rows.length - rows.length)
      : 0;
  const minimapItems =
    minimapSourceRows === null
      ? EMPTY_MINIMAP_ITEMS
      : deriveTimelineMinimapItems(minimapSourceRows);
  const minimapRowIndices =
    minimapSourceRows === null
      ? EMPTY_MINIMAP_ROW_INDICES
      : deriveTimelineMinimapRowIndices(minimapItems);
  const restoreRowIndex =
    restoringThreadPosition && rememberedPosition?.atEnd === false
      ? rows.findIndex((row) => row.id === rememberedPosition.rowId)
      : -1;
  const restoringAlwaysRender =
    restoringThreadPosition && restoreRowIndex >= 0 ? { indices: [restoreRowIndex] } : undefined;
  const showsEmptyState =
    rows.length === 0 &&
    unmatchedPendingApprovals.length === 0 &&
    !isWorking &&
    parentThreadLink === null &&
    historyControls === undefined &&
    footer === null;
  const nextOpening = nextListOpening(listOpeningState, !showsEmptyState, listIdentityKey);
  if (nextOpening !== listOpeningState) {
    setListOpeningState(nextOpening);
  }
  const listOpenedOn = nextOpening.mounted ? nextOpening.identity : null;
  const viewportRef = useRef<TimelineViewport | null>(null);
  const navigateTimeline = () => viewportRef.current?.navigate({ releasesFollow: true });
  const [minimapStore] = useState(createTimelineMinimapStore);
  const minimapRefreshFrameRef = useRef<number | null>(null);
  const litMinimapStripsRef = useRef<Set<HTMLSpanElement>>(new Set());
  const listHeaderHeightRef = useRef(0);
  const rememberRefineTimerRef = useRef<number | null>(null);
  const isRestoringPosition = () =>
    restoringThreadPosition && instanceCache.positionedVisitToken !== visitToken;
  const refreshMinimap = useStableCallback(() => {
    const state = listRef.current?.getState?.();
    if (isRestoringPosition() || state?.data !== rows) return;
    if (!state || minimapItems.length < TIMELINE_MINIMAP_MIN_ITEMS) {
      litMinimapStripsRef.current.clear();
      return;
    }

    const headerHeight = listHeaderHeightRef.current;
    const scroll = Math.max(0, state.scroll - headerHeight);
    const visibleRange = resolveTimelineMinimapVisibleRange({ ...state, scroll });
    // Binary search minimapRowIndices (strictly ascending) to touch only turns in view.
    const nextLit = new Set<HTMLSpanElement>();
    if (visibleRange.start !== null && visibleRange.end !== null) {
      const visibleStart = visibleRange.start + tailRowOffset;
      const visibleEnd = visibleRange.end + tailRowOffset;
      let lo = 0;
      let hi = minimapRowIndices.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (minimapRowIndices[mid]! <= visibleStart) lo = mid + 1;
        else hi = mid;
      }
      const firstCandidate = Math.max(0, lo - 1);
      for (let index = firstCandidate; index < minimapItems.length; index += 1) {
        const item = minimapItems[index]!;
        if (item.rowIndex > visibleEnd) break;
        if (
          !isTimelineMinimapTurnVisible(
            item.rowIndex,
            minimapItems[index + 1]?.rowIndex,
            visibleStart,
            visibleEnd,
          )
        ) {
          continue;
        }
        const strip = minimapStripMap.get(item.id);
        if (strip) nextLit.add(strip);
      }
    }
    const previousLit = litMinimapStripsRef.current;
    for (const strip of previousLit) {
      if (!nextLit.has(strip) && strip.dataset.inView !== "false") {
        strip.dataset.inView = "false";
      }
    }
    for (const strip of nextLit) {
      if (strip.dataset.inView !== "true") {
        strip.dataset.inView = "true";
      }
    }
    litMinimapStripsRef.current = nextLit;
    // Ignore rows ending within the offset minimap navigation leaves above its target, or
    // Next turn keeps retargeting the same row. 1px absorbs device-pixel scroll rounding.
    const currentInset = TIMELINE_MINIMAP_TARGET_OFFSET + 1;
    const currentRange = resolveTimelineMinimapVisibleRange({
      ...state,
      scroll: scroll + currentInset,
      scrollLength: state.scrollLength - currentInset,
    });
    const nextCurrentIndex = resolveTimelineMinimapCurrentIndex({
      visibleStart: currentRange.start === null ? null : currentRange.start + tailRowOffset,
      visibleEnd: currentRange.end === null ? null : currentRange.end + tailRowOffset,
      rowIndices: minimapRowIndices,
    });
    // The exact bottom, not the follow re-arm zone: Next can still scroll inside that zone.
    const { contentLength, scroll: stateScroll, scrollLength } = state;
    const atEnd =
      typeof contentLength === "number" &&
      Number.isFinite(contentLength) &&
      typeof stateScroll === "number" &&
      Number.isFinite(stateScroll) &&
      typeof scrollLength === "number" &&
      Number.isFinite(scrollLength)
        ? contentLength - stateScroll - scrollLength <= 1
        : (() => {
            const viewport = listRef.current?.getScrollableNode();
            return (
              viewport !== undefined &&
              viewport !== null &&
              viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 1
            );
          })();
    minimapStore.update({
      currentIndex: nextCurrentIndex,
      atEnd,
    });
  });

  const scheduleMinimapRefresh = useStableCallback(() => {
    if (minimapItems.length < TIMELINE_MINIMAP_MIN_ITEMS) {
      litMinimapStripsRef.current.clear();
      return;
    }
    if (minimapRefreshFrameRef.current !== null) {
      return;
    }
    // LegendList recycles row containers before React commits their positions.
    minimapRefreshFrameRef.current = requestAnimationFrame(() => {
      minimapRefreshFrameRef.current = null;
      refreshMinimap();
    });
  });

  const restoreReady = restoringThreadPosition && rows.length > 0;
  // Z: syncs LegendList's scroll position with which thread it shows. The list
  // is not keyed per thread and reports no "new data" event, and the restore
  // must land before paint, after LegendList's own layout effects applied the
  // new data. A citation request that arrives mid-restore takes over.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores LegendList's scroll position for the shown thread before paint, after the list's own layout
  useLayoutEffect(() => {
    const list = listRef.current;
    const viewport = viewportRef.current;
    if (!restoreReady || instanceCache.positionedVisitToken === visitToken || !list || !viewport) {
      return;
    }
    const deferPositionedCommit =
      !findOpenAtOpening && rememberedPosition?.atEnd !== false && citationRequest === null;
    let inLayoutEffect = true;
    const cancel = startTimelinePositionRestore({
      list,
      viewport,
      listIdentityKey,
      listOpenedOn,
      rememberedPosition,
      citationPending: citationRequest !== null,
      releaseForFind: findOpenAtOpening,
      onPositioned: () => {
        instanceCache.positionedVisitToken = visitToken;
        if (deferPositionedCommit && inLayoutEffect) {
          scheduleMinimapRefresh();
          startTransition(() => setPositionedVisitToken(visitToken));
          return;
        }
        if (deferPositionedCommit) {
          scheduleMinimapRefresh();
        }
        setPositionedVisitToken(visitToken);
      },
    });
    inLayoutEffect = false;
    return cancel;
  }, [
    citationRequest,
    findOpenAtOpening,
    instanceCache,
    listIdentityKey,
    listOpenedOn,
    listRef,
    rememberedPosition,
    restoreReady,
    scheduleMinimapRefresh,
    viewportRef,
    visitToken,
  ]);

  const [timelineViewportElement, setTimelineViewportElement] = useState<HTMLDivElement | null>(
    null,
  );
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
  const lastScrollInputAtRef = useRef(0);
  const lastTailScrollExpandAtRef = useRef(0);
  const handleListLoad = () => {
    onCitationListLoad();
    if (findOpen) {
      setFindListReady(true);
    } else {
      startTransition(() => setFindListReady(true));
    }
  };
  // Every full-screen viewer reports false when it unmounts, so a row that leaves the list
  // while full screen releases its pin too.
  const onAppFullscreenChange = (rowId: string, fullscreen: boolean) => {
    setFullscreenAppState((current) => {
      const currentRowId = current.visitToken === visitToken ? current.rowId : null;
      const nextRowId = fullscreen ? rowId : currentRowId === rowId ? null : currentRowId;
      return current.visitToken === visitToken && current.rowId === nextRowId
        ? current
        : { visitToken, rowId: nextRowId };
    });
  };
  const selectedRowIds = useSelectedTimelineRowIds(timelineViewportElement);
  const alwaysRenderIndices = [
    ...(restoringAlwaysRender?.indices ?? []),
    ...timelineRowSpanIndices(rows, selectedRowIds),
  ];
  // Screen readers can only reach headings in the DOM. Keeping the first and
  // last messages mounted lets heading navigation wrap to either end. Skip the
  // transient top pin during tail-window expansion so expanding older rows does
  // not mutate dataVersion and force LegendList to re-index during scrolling.
  const firstMessageRow = useInitialTailWindow ? undefined : rows.find(isMessageRow);
  const lastMessageRow = rows.findLast(isMessageRow);
  const alwaysRenderKeys = [
    ...(firstMessageRow ? [firstMessageRow.id] : []),
    ...(lastMessageRow && lastMessageRow !== firstMessageRow ? [lastMessageRow.id] : []),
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
  const handleAnchorReady = (info: { anchorIndex: number | undefined }) => {
    if (anchorMessageId !== null && info.anchorIndex !== undefined) {
      onAnchorReady(anchorMessageId, info.anchorIndex);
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
    { anchorOffset: CHAT_TIMELINE_ANCHOR_OFFSET },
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

  const pendingScrollToTopOnTailExpandRef = useRef(false);
  const pendingMinimapSelectRef = useRef<{
    readonly visitToken: number;
    readonly item: TimelineMinimapItem;
  } | null>(null);
  const expandTailWindowImmediately = useStableCallback(
    (options?: { readonly scrollToTop?: boolean }) => {
      if (!useInitialTailWindow) return;
      if (options?.scrollToTop) {
        pendingScrollToTopOnTailExpandRef.current = true;
      }
      setTailWindowState({
        visitToken,
        entryCount: tailWindowTargetCount,
        unit: tailWindowUnit,
        expanded: true,
      });
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- progressively expands a long thread's Frame 0 tail window while idle, pausing during active wheel scrolling
  useEffect(() => {
    if (!useInitialTailWindow) return;
    let timerId: number | null = null;
    let idleId: number | null = null;
    let disposed = false;
    const readNow = () =>
      typeof performance !== "undefined" && typeof performance.now === "function"
        ? performance.now()
        : Date.now();
    const commitStep = () => {
      if (disposed) return;
      const elapsedSinceWheel = readNow() - lastScrollInputAtRef.current;
      if (lastScrollInputAtRef.current > 0 && elapsedSinceWheel < INITIAL_TAIL_WHEEL_PAUSE_MS) {
        schedule(INITIAL_TAIL_WHEEL_PAUSE_MS - elapsedSinceWheel + 16);
        return;
      }
      const nextCount = Math.min(
        tailWindowTargetCount,
        activeTailEntryCount + INITIAL_TAIL_WINDOW_IDLE_STEP,
      );
      startTransition(() => {
        setTailWindowState((current) => {
          const currentMatches =
            current.visitToken === visitToken && current.unit === tailWindowUnit;
          const currentCount = currentMatches
            ? current.entryCount
            : INITIAL_TAIL_WINDOW_MIN_ENTRIES;
          const currentExpanded =
            current.visitToken === visitToken &&
            (current.expanded || current.unit !== tailWindowUnit);
          const targetCount = Math.max(currentCount, nextCount);
          const nextExpanded = currentExpanded || targetCount >= tailWindowTargetCount;
          if (
            currentMatches &&
            current.entryCount === targetCount &&
            current.expanded === nextExpanded
          ) {
            return current;
          }
          return {
            visitToken,
            entryCount: targetCount,
            unit: tailWindowUnit,
            expanded: nextExpanded,
          };
        });
      });
    };
    const schedule = (delayMs: number) => {
      if (disposed) return;
      timerId = window.setTimeout(
        () => {
          timerId = null;
          if (disposed) return;
          if (typeof window.requestIdleCallback === "function") {
            idleId = window.requestIdleCallback(
              () => {
                idleId = null;
                commitStep();
              },
              { timeout: 500 },
            );
          } else {
            commitStep();
          }
        },
        Math.max(16, Math.ceil(delayMs)),
      );
    };
    const delayMs =
      activeTailEntryCount <= INITIAL_TAIL_WINDOW_MIN_ENTRIES
        ? INITIAL_TAIL_IDLE_INITIAL_DELAY_MS
        : INITIAL_TAIL_IDLE_STEP_DELAY_MS;
    schedule(delayMs);
    return () => {
      disposed = true;
      if (timerId !== null) window.clearTimeout(timerId);
      if (idleId !== null && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleId);
      }
    };
  }, [
    activeTailEntryCount,
    tailWindowTargetCount,
    tailWindowUnit,
    useInitialTailWindow,
    visitToken,
  ]);

  const previousTailWindowRef = useRef<{
    readonly visitToken: number;
    readonly count: number;
    readonly active: boolean;
  }>({
    visitToken: 0,
    count: 0,
    active: false,
  });
  const hasTimelineEntries = timelineEntries.length > 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the viewport anchored to the bottom and fulfills pending top/minimap jumps as a long thread expands from its Frame 0 tail window
  useLayoutEffect(() => {
    if (!useInitialTailWindow && hasTimelineEntries) {
      markTimelineInstanceFullList(instanceSlot, visitToken);
    }
    const previous = previousTailWindowRef.current;
    previousTailWindowRef.current = {
      visitToken,
      count: activeTailEntryCount,
      active: useInitialTailWindow,
    };
    if (previous.visitToken !== visitToken) {
      pendingScrollToTopOnTailExpandRef.current = false;
      if (pendingMinimapSelectRef.current?.visitToken !== visitToken) {
        pendingMinimapSelectRef.current = null;
      }
      return;
    }
    if (!previous.active || (useInitialTailWindow && activeTailEntryCount <= previous.count)) {
      return;
    }
    if (!useInitialTailWindow) {
      const pendingMinimap = pendingMinimapSelectRef.current;
      if (pendingMinimap !== null && pendingMinimap.visitToken === visitToken) {
        pendingMinimapSelectRef.current = null;
        pendingScrollToTopOnTailExpandRef.current = false;
        const resolvedIndex = rows.findIndex((row) => row.id === pendingMinimap.item.id);
        const targetIndex = resolvedIndex >= 0 ? resolvedIndex : pendingMinimap.item.rowIndex;
        void listRef.current?.scrollToIndex({
          index: targetIndex,
          animated: !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
          viewOffset: TIMELINE_MINIMAP_TARGET_OFFSET,
        });
        scheduleMinimapRefresh();
        return;
      }
      if (pendingScrollToTopOnTailExpandRef.current) {
        pendingScrollToTopOnTailExpandRef.current = false;
        void listRef.current?.scrollToOffset({ offset: 0, animated: false });
        scheduleMinimapRefresh();
        return;
      }
    }
    if (liveFollowEnabled && !anchoredEndSpace && !findActive && !citationPositioning) {
      const list = listRef.current;
      const scrollNode = list?.getScrollableNode();
      if (
        list &&
        scrollNode &&
        scrollNode.scrollHeight - scrollNode.scrollTop - scrollNode.clientHeight > 2
      ) {
        void list.scrollToEnd({ animated: false });
      }
    }
    if (!useInitialTailWindow) {
      scheduleMinimapRefresh();
    }
  }, [
    activeTailEntryCount,
    anchoredEndSpace,
    citationPositioning,
    findActive,
    hasTimelineEntries,
    instanceSlot,
    listRef,
    liveFollowEnabled,
    rows,
    scheduleMinimapRefresh,
    useInitialTailWindow,
    visitToken,
  ]);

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
  const refineRememberedPositionFromDom = useStableCallback((followingEnd: boolean) => {
    const state = listRef.current?.getState?.();
    if (isRestoringPosition() || state?.data !== rows) return;
    const isAtEnd = resolveTimelineIsAtEnd(state);
    const position = state.data.length ? resolveWorkGroupScrollAnchor(state) : undefined;
    if (!position || isAtEnd === undefined) return;
    const index = state.indexByKey(position.rowId);
    const row = index === undefined ? undefined : state.elementAtIndex(index);
    const element = listRef.current?.getScrollableNode();
    if (!row || !element) return;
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
  });
  const rememberPosition = (followingEnd: boolean) => {
    const state = listRef.current?.getState?.();
    if (isRestoringPosition() || state?.data !== rows) return;
    const isAtEnd = resolveTimelineIsAtEnd(state);
    const position = state.data.length ? resolveWorkGroupScrollAnchor(state) : undefined;
    if (position && isAtEnd !== undefined) {
      const index = state.indexByKey(position.rowId);
      const rowTop = index === undefined ? undefined : state.positionAtIndex(index);
      if (rowTop !== undefined && Number.isFinite(rowTop)) {
        // Derive offsetWithinRow from LegendList's cached geometry to avoid forced layout on every scroll tick.
        const measured = {
          ...position,
          offsetWithinRow: state.scroll - listHeaderHeightRef.current - rowTop,
          scrollOffset: state.scroll,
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
        if (!isAtEnd) {
          if (rememberRefineTimerRef.current !== null) {
            window.clearTimeout(rememberRefineTimerRef.current);
          }
          rememberRefineTimerRef.current = window.setTimeout(() => {
            rememberRefineTimerRef.current = null;
            refineRememberedPositionFromDom(followingEnd);
          }, 250);
        } else if (rememberRefineTimerRef.current !== null) {
          window.clearTimeout(rememberRefineTimerRef.current);
          rememberRefineTimerRef.current = null;
        }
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

  const gapSeamsByRow = historyControls?.gaps?.length
    ? historyGapSeamsByRow(historyControls.gaps, rows, timelineRowHistoryEndOrdinal)
    : EMPTY_GAP_SEAMS_BY_ROW;
  const historyAutoLoadSuppressed =
    restoringThreadPosition ||
    isSettlingList ||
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

  const handleScroll = (allowTailPrefetch: boolean) => {
    if (isRestoringPosition() || listRef.current?.getState?.().data !== rows) return;
    const isAtEnd = rememberPosition(liveFollowEnabled && !anchoredEndSpace);
    if (allowTailPrefetch && useInitialTailWindow && !liveFollowEnabled) {
      const state = listRef.current?.getState?.();
      if (state && state.contentLength > state.scrollLength + 1) {
        if (state.scroll < INITIAL_TAIL_TOP_IMMEDIATE_EXPAND_PX) {
          expandTailWindowImmediately();
        } else if (
          state.scroll <
          Math.min(INITIAL_TAIL_TOP_PREFETCH_PX, Math.max(320, state.scrollLength * 0.5))
        ) {
          const now =
            typeof performance !== "undefined" && typeof performance.now === "function"
              ? performance.now()
              : Date.now();
          if (now - lastTailScrollExpandAtRef.current >= INITIAL_TAIL_SCROLL_EXPAND_COOLDOWN_MS) {
            lastTailScrollExpandAtRef.current = now;
            const nextCount = Math.min(
              tailWindowTargetCount,
              activeTailEntryCount + INITIAL_TAIL_WINDOW_SCROLL_STEP,
            );
            startTransition(() => {
              setTailWindowState((current) => {
                const currentMatches =
                  current.visitToken === visitToken && current.unit === tailWindowUnit;
                const currentCount = currentMatches
                  ? current.entryCount
                  : INITIAL_TAIL_WINDOW_MIN_ENTRIES;
                const currentExpanded =
                  current.visitToken === visitToken &&
                  (current.expanded || current.unit !== tailWindowUnit);
                const targetCount = Math.max(currentCount, nextCount);
                const nextExpanded = currentExpanded || targetCount >= tailWindowTargetCount;
                if (
                  currentMatches &&
                  current.entryCount === targetCount &&
                  current.expanded === nextExpanded
                ) {
                  return current;
                }
                return {
                  visitToken,
                  entryCount: targetCount,
                  unit: tailWindowUnit,
                  expanded: nextExpanded,
                };
              });
            });
          }
        }
      }
    }
    if (isAtEnd !== undefined && !citationPositioning) {
      onIsAtEndChange(isAtEnd);
    }
    scheduleMinimapRefresh();
    if (historyControls !== undefined || historyAutoLoadRef.current.phase !== "idle") {
      dispatchHistoryAutoLoad("scroll");
    }
  };
  const handleListScroll = () => handleScroll(true);
  const handleScrollStable = useStableCallback(() => handleScroll(false));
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
    minimapStore.update({
      hasPersistentGutter: resolveTimelineMinimapHasPersistentGutter(sideGutter),
      hitStrip: resolveTimelineMinimapHitStrip(sideGutter),
    });
  };
  // Rows added, removed or rewrapped (chat width) change the content size,
  // which moves the scroll position, the overflow, and the content lane width.
  const handleContentSizeChanged = useStableCallback((laidOutData: unknown) => {
    // The first laid-out content of a newly shown thread ends its settling; a
    // frame the previous thread scheduled laid out the previous thread's rows.
    if (laidOutData === rows) {
      markTimelineInstanceSettled(instanceSlot, visitToken);
      if (isWorking && !syncing && !prefersReducedMotion) {
        setSettledVisitToken((current) => (current === visitToken ? current : visitToken));
      }
      if (historyAutoLoadRef.current.phase === "settling") {
        cancelAutoLoadSettleFrame();
        dispatchHistoryAutoLoad("layout-settled");
      }
    }
    handleScroll(false);
  });
  // The content lane only moves or changes width with the viewport, the chat
  // width setting or the canvas insets (which resize its row frame), never with
  // streamed content; measuring per content frame would force a layout on every chunk.
  const measuredLaneWidthRef = useRef<string | null>(null);
  const observeLaneWidth = useStableCallback((lane: HTMLDivElement | null) => {
    const frame = lane?.parentElement;
    if (!lane || !frame) return;
    return observeResize(
      [frame, lane],
      () => {
        const widths = `${frame.clientWidth}:${lane.clientWidth}`;
        if (widths === measuredLaneWidthRef.current) return;
        measuredLaneWidthRef.current = widths;
        const viewportElement = lane.closest<HTMLElement>("[data-assistant-citation-viewport]");
        if (viewportElement) measureTimelineGutter(viewportElement);
      },
      { flush: false },
    );
  });
  const attachTimelineViewportElement = useStableCallback(
    (viewportElement: HTMLDivElement | null) => {
      if (findOpen || citationRequest !== null) {
        setTimelineViewportElement(viewportElement);
      } else {
        startTransition(() => setTimelineViewportElement(viewportElement));
      }
      if (!viewportElement) return;
      const stopObserving = observeResize(
        viewportElement,
        () => {
          measureTimelineGutter(viewportElement);
          scheduleMinimapRefresh();
        },
        { flush: false },
      );
      return () => {
        stopObserving();
        startTransition(() => setTimelineViewportElement(null));
      };
    },
  );

  // Built from props after the last hook so the compiler can memoize the row context; a map
  // made before a hook would rebuild it, and re-render every row, on each streamed update.
  const pendingApprovalsByRequestId =
    pendingApprovals.length === 0
      ? EMPTY_PENDING_APPROVALS_MAP
      : new Map(
          pendingApprovals
            .filter(isVisiblePendingApproval)
            .map((approval) => [approval.requestId, approval]),
        );
  const sharedState: TimelineRowSharedState = {
    pendingApprovals: pendingApprovalsByRequestId,
    respondingRequestIds,
    canOperateThread,
    onRespondToApproval,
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
    workGroupViewState,
  };
  const compactionAwaitingRow =
    isCompacting &&
    !rows.some(
      (row) =>
        (row.kind === "context-compaction" && row.active) ||
        (row.kind === "working" && row.compacting),
    );
  const backgroundWorktreeSetup =
    worktreeSetup !== null &&
    worktreeSetup.phase === "running" &&
    worktreeSetupAgentStarted(worktreeSetup) &&
    latestRun?.startedAt != null
      ? worktreeSetup
      : null;
  const activityState: TimelineRowActivityState = {
    isWorking,
    isCompacting: compactionAwaitingRow,
    isRevertingCheckpoint,
    backgroundWorktreeSetup,
    awaitingUser: awaitingUser !== null,
    isPreparingWorktree,
    providerStartingLabel,
    providerStarting,
    latestRunId: latestRun?.runId ?? null,
    liveAnswerPreview:
      isWorking && toolCallVisibility === "zen" ? liveAnswerPreview(timelineEntries) : null,
  };
  const listHeaderLeadingContent =
    parentThreadLink === null ? (
      topFadeEnabled ? (
        TIMELINE_LIST_FADE_HEADER
      ) : (
        TIMELINE_LIST_HEADER
      )
    ) : (
      <div className="messages-timeline-row-frame">
        <div className="chat-content-lane pt-1 sm:pt-2">
          <TimelineSystemDivider
            label={
              parentThreadLink.relation?.label ??
              (parentThreadLink.sideChat
                ? gt({
                    context: "divider label; the parent thread title follows as a link",
                  })`Context from`
                : gt({
                    context: "divider label; the parent thread title follows as a link",
                  })`Subagent of`)
            }
            detail={
              parentThreadLink.environmentLabel === undefined
                ? parentThreadLink.title
                : gt`${{ title: parentThreadLink.title }} on ${{ environment: parentThreadLink.environmentLabel }}`
            }
            icon={parentThreadLink.sideChat ? MessagesSquareIcon : BotIcon}
            {...(parentThreadLink.open === undefined
              ? {}
              : {
                  actionLabel: parentThreadLink.relation?.actionLabel ?? gt`Open parent thread`,
                  onAction: parentThreadLink.open,
                })}
          />
        </div>
      </div>
    );
  const attachListHeaderElement = useStableCallback((element: HTMLDivElement | null) => {
    if (!element) {
      listHeaderHeightRef.current = 0;
      return;
    }
    if (typeof ResizeObserver === "undefined") {
      listHeaderHeightRef.current = element.offsetHeight;
      return;
    }
    return observeResize(
      element,
      (entries) => {
        const observed = entries[0]?.borderBoxSize?.[0]?.blockSize;
        listHeaderHeightRef.current =
          typeof observed === "number" && Number.isFinite(observed)
            ? observed
            : element.offsetHeight;
      },
      { flush: false },
    );
  });
  const listHeader = (
    <div ref={attachListHeaderElement}>
      <div
        className="messages-timeline-row-frame pointer-events-none h-0 overflow-hidden"
        aria-hidden="true"
      >
        <div ref={observeLaneWidth} className="chat-content-lane" />
      </div>
      {parentThreadLink === null ? listHeaderLeadingContent : null}
      {historyControls ? <TimelineHistoryControl {...historyControls} /> : null}
      {parentThreadLink !== null ? listHeaderLeadingContent : null}
    </div>
  );

  const registerTimeline = canvas?.registerTimeline;
  const shouldPreserveReadingPosition = useStableCallback(
    () =>
      !liveFollowEnabled &&
      !anchoredEndSpace &&
      !findActive &&
      !citationPositioning &&
      !isRestoringPosition(),
  );
  // Stable so the list attaches once per mount, not on every render.
  const setTimelineList = useStableCallback((list: LegendListRef | null) => {
    listRef.current = list;
    const scrollNode: HTMLElement | null = list?.getScrollableNode() ?? null;
    if (registerTimeline) {
      startTransition(() => registerTimeline(scrollNode));
    }
    const recordScrollInput = () => {
      lastScrollInputAtRef.current =
        typeof performance !== "undefined" && typeof performance.now === "function"
          ? performance.now()
          : Date.now();
      noteOptimisticNavigationInput();
    };
    if (scrollNode) {
      scrollNode.addEventListener("wheel", recordScrollInput, { passive: true });
      scrollNode.addEventListener("touchmove", recordScrollInput, { passive: true });
    }
    const viewport = scrollNode
      ? attachTimelineViewport(scrollNode, (frame) => {
          const rowId = frame.closest<HTMLElement>("[data-timeline-row-id]")?.dataset.timelineRowId;
          if (rowId && list) {
            list.cancelScroll();
            list.anchorVisibleContent({ key: rowId });
          }
        })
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
    const stopTrackingScrollInput = viewport?.subscribe((navigation) => {
      if (navigation.source !== "command") {
        recordScrollInput();
      }
      if (navigation.source === "key" && navigation.key === "Home") {
        expandTailWindowImmediately({ scrollToTop: true });
      }
    });
    const stopRememberingRelease = viewport?.onFollowReleased(rememberReleasedPosition);
    let contentSizeFrame: number | null = null;
    // LegendList lays rows out from layout effects; the next frame sees them settled.
    let scheduledData: unknown = null;
    const scheduleContentSizeChanged = () => {
      if (!list) return;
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
    const stopListeningToHeaderSize = list?.getState().listen("headerSize", (size) => {
      headerSizeRef.current = Number.isFinite(size) ? size : 0;
    });
    scheduleContentSizeChanged();
    return () => {
      stopListeningToContentSize?.();
      stopListeningToHeaderSize?.();
      stopListeningToViewportNavigation?.();
      stopPreservingReadingPosition?.();
      stopRememberingRelease?.();
      cancelAutoLoadSettleFrame();
      headerSizeRef.current = 0;
      stopTrackingScrollInput?.();
      if (scrollNode) {
        scrollNode.removeEventListener("wheel", recordScrollInput);
        scrollNode.removeEventListener("touchmove", recordScrollInput);
      }
      if (contentSizeFrame !== null) cancelAnimationFrame(contentSizeFrame);
      detachViewport?.();
      viewport?.dispose();
      if (viewportRef.current === viewport) viewportRef.current = null;
      if (minimapRefreshFrameRef.current !== null) {
        cancelAnimationFrame(minimapRefreshFrameRef.current);
        minimapRefreshFrameRef.current = null;
      }
      if (rememberRefineTimerRef.current !== null) {
        window.clearTimeout(rememberRefineTimerRef.current);
        rememberRefineTimerRef.current = null;
      }
      litMinimapStripsRef.current.clear();
      listRef.current = null;
      if (registerTimeline) {
        startTransition(() => registerTimeline(null));
      }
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
    setPlayingAudioState((current) => {
      const base = current.visitToken === visitToken ? current.rows : EMPTY_AUDIO_ROWS;
      const playing = !audio.paused && !audio.ended;
      if (playing === base.has(audio)) return current;
      const next = new Map(base);
      if (playing) next.set(audio, rowId);
      else next.delete(audio);
      return { visitToken, rows: next };
    });
  };
  const onAudioUnmount = useStableCallback((audio: HTMLAudioElement) => {
    setPlayingAudioState((current) => {
      if (!current.rows.has(audio)) return current;
      const next = new Map(current.rows);
      next.delete(audio);
      return { visitToken: current.visitToken, rows: next };
    });
  });
  const gapRowsKey = gapSeamsByRow.size === 0 ? "" : JSON.stringify([...gapSeamsByRow]);
  const onLoadGap = historyControls?.onLoadGap;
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
      <div
        className="messages-timeline-row-frame"
        onPlayCapture={(event) => onAudioPlaybackChange(item.id, event)}
        onPauseCapture={(event) => onAudioPlaybackChange(item.id, event)}
        onEndedCapture={(event) => onAudioPlaybackChange(item.id, event)}
      >
        <div
          // An HTML preview can run wider than this lane, which stays the chat column's width.
          className={cn("chat-content-lane", item.kind !== "html-render" && "overflow-x-clip")}
          data-timeline-root="true"
        >
          <AudioPreviewUnmountContext value={onAudioUnmount}>
            <TimelineRowContent row={item} />
          </AudioPreviewUnmountContext>
        </div>
      </div>
    </TimelineRowCtx>
  );
  const listExtraData = {
    identity: listIdentityKey,
    rowCount: rows.length,
    sharedState,
    gapRowsKey,
    gapLoading: gapSeamsByRow.size > 0 && historyLoading,
  };
  const timelineListFooter = (
    <TimelineListFooter
      composerInset={anchoredEndSpace ? 0 : contentInsetEndAdjustment}
      onGrow={onFooterGrow}
      status={footerStatus}
    >
      {gapControls(null)}
      {footer}
      {unmatchedPendingApprovals.length > 0 ? (
        <TimelineRowCtx value={sharedState}>
          <div className="messages-timeline-row-frame">
            <div className="chat-content-lane overflow-x-clip" data-timeline-root="true">
              <WorkLogBlock>
                {unmatchedPendingApprovals.map((approval) => (
                  <TimelinePendingApprovalRow key={approval.requestId} approval={approval} />
                ))}
              </WorkLogBlock>
            </div>
          </div>
        </TimelineRowCtx>
      ) : null}
    </TimelineListFooter>
  );

  const forwardMinimapWheel = useStableCallback((event: WheelEvent) => {
    const scrollNode = listRef.current?.getScrollableNode();
    if (scrollNode) forwardWheelToTimeline(event, scrollNode);
  });
  const onSelectMinimapItem = useStableCallback((item: TimelineMinimapItem) => {
    navigateTimeline();
    if (useInitialTailWindow) {
      pendingMinimapSelectRef.current = { visitToken, item };
      expandTailWindowImmediately();
      return;
    }
    void listRef.current?.scrollToIndex({
      index: item.rowIndex,
      animated: !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
      viewOffset: TIMELINE_MINIMAP_TARGET_OFFSET,
    });
  });

  if (showsEmptyState) {
    return (
      <div
        className="relative flex h-full min-h-0 items-center justify-center ps-(--chat-lane-inset-start) pe-(--chat-lane-inset-end)"
        data-timeline-loading={hideEmptyPlaceholder ? "true" : undefined}
        style={{ paddingBottom: hideEmptyPlaceholder ? undefined : emptyPlaceholderInset }}
      >
        {footerStatus === null ? null : (
          <div className="chat-composer-lane pointer-events-none absolute inset-x-0 top-0">
            {listHeaderLeadingContent}
            {footerStatus}
          </div>
        )}
        {hideEmptyPlaceholder ? null : (
          <p className="text-sm text-muted-foreground">
            <T>Send a message to start the conversation.</T>
          </p>
        )}
      </div>
    );
  }

  return (
    <TooltipProvider>
      <MarkdownFindContext value={findActive}>
        <TimelineRowActivityCtx value={activityState}>
          <TooltipScrollDismissArea
            ref={attachTimelineViewportElement}
            className="relative h-full min-h-0"
            data-assistant-citation-viewport="true"
            // Scopes the find ::highlight rules in index.css to a timeline that is searching.
            data-thread-find-highlights={findActive ? "" : undefined}
          >
            {(onCiteAssistantText || onAskAssistantTextInSideChat || readFromHere) &&
            citationThreadRef ? (
              <AssistantSelectionToolbar
                viewport={timelineViewportElement}
                threadRef={citationThreadRef}
                {...(onCiteAssistantText ? { onCite: onCiteAssistantText } : {})}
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
              maintainScrollAtEnd={
                citationPositioning ||
                (restoringThreadPosition && rememberedPosition?.atEnd === false) ||
                anchoredEndSpace ||
                !liveFollowEnabled ||
                fullscreenAppRowId !== null
                  ? false
                  : restoringThreadPosition
                    ? TIMELINE_MAINTAIN_SCROLL_AT_END_RESTORING
                    : isWorking &&
                        !syncing &&
                        !prefersReducedMotion &&
                        !isSettlingList &&
                        msSinceLastComposerKeystroke() >= 300
                      ? TIMELINE_MAINTAIN_SCROLL_AT_END_SMOOTH
                      : TIMELINE_MAINTAIN_SCROLL_AT_END
              }
              // A restore owns the scroll position until it lands. Anchoring would
              // move it for the previous thread's header as the list swaps threads.
              maintainVisibleContentPosition={
                findActive || citationPositioning || restoringThreadPosition
                  ? false
                  : maintainVisibleContentPosition
              }
              maintainScrollAtEndThreshold={1}
              onScroll={handleListScroll}
              onItemSizeChanged={scheduleMinimapRefresh}
              onMetricsChange={handleListMetricsChange}
              // Keyboard scrolling only moves the focused element; F6 and clicks land here.
              tabIndex={-1}
              data-workspace-focus-default
              // LegendList defaults this to true and writes inline overflowX: "auto", overriding overflow-x-hidden.
              showsHorizontalScrollIndicator={false}
              className={cn(
                "messages-timeline-scroll scrollbar-gutter-both h-full min-h-0 overflow-x-hidden overscroll-y-contain [overflow-anchor:none]",
                topFadeEnabled && "topbar-scroll-fade",
              )}
              ListHeaderComponent={listHeader}
              ListFooterComponent={timelineListFooter}
            />
            <ConnectedTimelineMinimap
              store={minimapStore}
              items={minimapItems}
              stripMap={minimapStripMap}
              onWheel={forwardMinimapWheel}
              onSelect={onSelectMinimapItem}
            />
          </TooltipScrollDismissArea>
        </TimelineRowActivityCtx>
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
  const rule = cn(
    "h-px flex-1",
    dashed ? "border-border/70 border-t border-dashed" : "bg-border/70",
  );
  return (
    <button
      type="button"
      {...props}
      className="flex w-full cursor-pointer items-center gap-3 py-1.5 text-muted-foreground text-xs hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-default"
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

// LegendList estimates unmeasured rows from their type's average. Bucket long messages by
// both character length and line count so recycler pools stay bounded across sessions.
function getItemType(item: MessagesTimelineRow) {
  if (item.kind !== "message") return item.kind;
  const text = item.message.text;
  const lengthBucket = Math.max(
    0,
    Math.min(6, Math.floor(Math.log2(Math.max(1, text.length) / 1000))),
  );
  if (lengthBucket < 2) {
    return `message:${item.message.role}:${lengthBucket}`;
  }
  let newlines = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) newlines += 1;
  }
  const lineBucket = Math.min(6, Math.floor(Math.log2(Math.max(1, newlines))));
  return `message:${item.message.role}:${lengthBucket}:${lineBucket}`;
}

const TimelineRowContent = memo(function TimelineRowContent({ row }: { row: TimelineRow }) {
  const isExpandedToolGroup = row.kind === "work" && row.isExpandedToolGroup;
  const isSubagentGroup = row.kind === "event" && row.projectedItem.item.type === "subagent";
  const isWorkLogRow =
    row.kind === "work" ||
    row.kind === "work-live" ||
    row.kind === "work-toggle" ||
    row.kind === "thinking";
  const isExpandedToolGroupHeader =
    (row.kind === "work-toggle" || row.kind === "work-live" || row.kind === "thinking") &&
    row.expanded === true;

  return (
    <div
      className={cn(
        isWorkLogRow || isSubagentGroup
          ? undefined
          : row.kind === "turn-fold" || row.kind === "working"
            ? "pb-1.5"
            : row.kind === "message" && row.groupedWithNext
              ? "pb-1"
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
      )}
      data-timeline-row-id={row.id}
      data-timeline-row-kind={row.kind}
      data-message-id={
        row.kind === "message" || row.kind === "assistant-meta" ? row.message.id : undefined
      }
      data-message-role={row.kind === "message" ? row.message.role : undefined}
    >
      {isWorkLogRow ? (
        <WorkLogBlock
          continues={row.continuesWorkLog}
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
        </WorkLogBlock>
      ) : null}
      {row.kind === "turn-fold" ? <TurnFoldTimelineRow key={row.id} row={row} /> : null}
      {row.kind === "attempt-fold" ? <AttemptFoldTimelineRow row={row} /> : null}
      {row.kind === "context-compaction" ? <ContextCompactionTimelineRow row={row} /> : null}
      {row.kind === "message" && row.message.role === "user" ? <UserMessageRow row={row} /> : null}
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

function WorktreeSetupTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "worktree-setup" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const terminalId = row.snapshot.setupScript?.terminalId ?? null;
  const openTerminal = ctx.onOpenWorktreeSetupTerminal;
  const onOpenTerminal = openTerminal && terminalId ? () => openTerminal(terminalId) : null;
  return (
    <WorktreeSetupCard
      snapshot={row.snapshot}
      embedded={row.embedded}
      onCancel={row.embedded ? null : ctx.onCancelWorktreeSetup}
      onWorkLocally={
        !row.embedded && row.snapshot.phase === "running" ? ctx.onWorktreeSetupWorkLocally : null
      }
      onOpenTerminal={onOpenTerminal}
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
  const content = (
    <span className="flex min-w-0 items-center gap-1.5">
      {row.failed ? (
        <CircleAlertIcon aria-hidden="true" className="size-3 shrink-0" />
      ) : (
        <Minimize2Icon aria-hidden="true" className="size-3" />
      )}
      {row.tokenCounts ? (
        <>
          {row.title ? (
            <T>
              <Var>{row.title}</Var> <Var>{row.tokenCounts.before}</Var>
              <ArrowRightIcon aria-hidden="true" className="size-3" />
              <Var>{row.tokenCounts.after}</Var> tokens
            </T>
          ) : (
            <T>
              Context compacted <Var>{row.tokenCounts.before}</Var>
              <ArrowRightIcon aria-hidden="true" className="size-3" />
              <Var>{row.tokenCounts.after}</Var> tokens
            </T>
          )}
        </>
      ) : row.failure ? (
        <span className="shrink-0 whitespace-nowrap">{label}</span>
      ) : (
        label
      )}
      {row.failure ? (
        // oxlint-disable-next-line t3code/no-untranslated-copy -- separator before server-authored failure text
        <span className="min-w-0 opacity-80">&middot; {row.failure}</span>
      ) : null}
    </span>
  );
  return (
    <div
      role="separator"
      aria-label={row.failure ? `${label}: ${row.failure}` : label}
      className={cn(
        "mx-auto flex w-full max-w-(--chat-content-max-width) items-center gap-3 py-1 text-xs",
        row.failed ? "text-destructive" : "text-muted-foreground",
      )}
    >
      <span className={cn("h-px flex-1", row.failed ? "bg-destructive/30" : "bg-border/70")} />
      <span
        ref={row.active ? observeVisibleAnimation : undefined}
        className="relative min-w-0 overflow-hidden"
      >
        {content}
        {row.active ? <ActivityShimmerOverlay>{content}</ActivityShimmerOverlay> : null}
      </span>
      <span className={cn("h-px flex-1", row.failed ? "bg-destructive/30" : "bg-border/70")} />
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

  return (
    <div className="group/timeline-row border-b border-border/60 pb-2 pe-0.5 pt-1">
      <div className="relative flex items-center gap-1">
        <button
          type="button"
          aria-expanded={row.expanded}
          data-scroll-anchor-ignore
          onClick={toggle}
          aria-busy={loading}
          className="flex cursor-pointer select-none items-center gap-1 rounded-md px-1 text-sm leading-relaxed text-muted-foreground tabular-nums transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
        >
          <span>
            {row.label}
            {error ? ` · ${error}` : ""}
          </span>
          {row.expanded ? (
            <ChevronDownIcon className="size-3.5" />
          ) : (
            <ChevronRightIcon className="size-3.5" />
          )}
        </button>
        <TimelineRowTimestamp
          createdAt={row.createdAt}
          timestampFormat={ctx.timestampFormat}
          className="ms-auto"
        />
      </div>
      {loading ? <WorkHistorySkeleton /> : null}
    </div>
  );
}

function AttemptFoldTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "attempt-fold" }> }) {
  const ctx = use(TimelineRowCtx);
  const { loading, error, toggle } = useDeferredWorkLoading(row, () =>
    ctx.onToggleAttemptFold(row.attemptId),
  );

  return (
    <div>
      <button
        type="button"
        aria-expanded={row.expanded}
        data-scroll-anchor-ignore
        data-superseded-attempt-id={row.attemptId}
        onClick={toggle}
        aria-busy={loading}
        className="flex w-full cursor-pointer select-none items-center gap-2 rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 text-left transition-colors hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
      >
        {row.expanded ? (
          <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className="text-xs font-medium text-foreground/80">
          {row.label}
          {error ? ` · ${error}` : ""}
        </span>
        <span className="text-2xs text-muted-foreground">
          <T>Cut off by a steer</T>
        </span>
      </button>
      {loading ? <WorkHistorySkeleton /> : null}
    </div>
  );
}
