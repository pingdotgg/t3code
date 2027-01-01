import { deriveWorkflowAgentCounts } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import type { LegendListRef } from "@legendapp/list/react";
import {
  deriveRunlessWorkStartedAt,
  deriveThreadActivityRun,
  deriveThreadStructureRuntime,
} from "@t3tools/client-runtime/state/thread-execution";
import { createQuestionHistoryProjector } from "@t3tools/client-runtime/state/thread-requests";
import { EnvironmentId, type RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { useRef, useState, type ReactNode, type ComponentProps } from "react";

import { useIncrementalTimelineEntries } from "~/hooks/useIncrementalTimelineEntries";
import { SideThreadsOpenContext } from "~/hooks/useSideThreadTrigger";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useTheme } from "~/hooks/useTheme";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";
import {
  lockSelectionDuringTimelineDrag,
  TIMELINE_SELECTION_DRAG_LOCK_CLASS,
} from "~/lib/timelineSelectionDragLock";
import { deriveActiveWorkStartedAt, derivePhase } from "~/session-logic";
import type { ChatFileAttachment } from "~/types";

import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { MessagesTimeline, type MessagesTimelineHistoryControls } from "./MessagesTimeline";
import { ScrollToEndButton } from "./TimelineOverlays";
import type { TimelineRow, TurnItemSource } from "./timelineRowContext";
import { useTimelineFollow } from "./useTimelineFollow";

// The timeline needs an environment id to key its rows. No environment answers to this one, so a
// row that would ask the thread's environment for something gets nothing.
const NO_ENVIRONMENT_ID = EnvironmentId.make("guest");
const NO_TURN_DIFFS: ReadonlyArray<never> = [];
const NO_OPTIMISTIC_MESSAGES: ReadonlyArray<never> = [];
const ignore = () => {};

type TimelineInteractions = Pick<
  ComponentProps<typeof MessagesTimeline>,
  | "pendingApprovals"
  | "respondingRequestIds"
  | "canOperateThread"
  | "onOpenToolDiff"
  | "onRespondToApproval"
  | "awaitingUser"
  | "awaitingRequestId"
>;

/** No environment actions. Only full-access guests supply request handlers over guest HTTP. */
export function ReadOnlyThreadTimeline(
  props: TimelineInteractions & {
    /** Keys the list. It holds no ":" so the timeline finds no environment thread behind it. */
    readonly threadKey: string;
    readonly projection: OrchestrationV2ThreadProjection;
    /** The projection is a kept copy that a stream still has to bring up to date. */
    readonly syncing?: boolean;
    /** The last read failed, so activity the projection still shows may be over. */
    readonly stale?: boolean;
    readonly historyControls: MessagesTimelineHistoryControls | undefined;
    /** Where expanded rows read an item's detail. */
    readonly turnItemSource: TurnItemSource;
    /** Preview URLs for the messages' attachments, keyed by attachment id. */
    readonly attachmentUrls: (
      items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
    ) => ReadonlyMap<string, string>;
    readonly onImageExpand: (preview: ExpandedImagePreview) => void;
    readonly onFileOpen: (file: ChatFileAttachment) => void;
    readonly renderHtmlRender: (row: Extract<TimelineRow, { kind: "html-render" }>) => ReactNode;
    readonly renderFooter?: (items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>) => ReactNode;
    /** What stands below the timeline, where the composer would. */
    readonly children: (controls: {
      readonly scrollToEnd: () => void;
      readonly activeRunId: RunId | null;
    }) => ReactNode;
  },
) {
  const {
    threadKey,
    projection,
    syncing = false,
    stale = false,
    historyControls,
    turnItemSource,
    attachmentUrls,
    onImageExpand,
    onFileOpen,
    renderHtmlRender,
    renderFooter,
    children,
    canOperateThread = false,
    ...interactions
  } = props;
  const listRef = useRef<LegendListRef | null>(null);
  const composerSlotRef = useRef<HTMLDivElement | null>(null);
  const ownerWindow = useOwnerWindow();
  const { resolvedTheme } = useTheme();
  // The rest is what ChatView derives from the same projection.
  const [projectQuestionHistory] = useState(() => createQuestionHistoryProjector());
  const items = projectQuestionHistory(projection);
  const entries = useIncrementalTimelineEntries(threadKey, {
    visibleTurnItems: items,
    optimisticMessages: NO_OPTIMISTIC_MESSAGES,
    attachmentUrlById: attachmentUrls(items),
    attempts: projection.attempts,
    nodes: projection.nodes,
    plans: projection.plans,
  });
  const activityRun = deriveThreadActivityRun(projection);
  const runtime = deriveThreadStructureRuntime(projection);
  const runlessWorkStartedAt = deriveRunlessWorkStartedAt(projection);
  const isWorking = !stale && (derivePhase(runtime) === "running" || runlessWorkStartedAt !== null);
  const workStartedAt =
    deriveActiveWorkStartedAt(activityRun, runtime, null) ?? runlessWorkStartedAt;
  const runningRunId = runtime?.activeRunId ?? null;
  const follow = useTimelineFollow({
    legendListRef: listRef,
    composerTimelineInset: 0,
    routeThreadKey: threadKey,
    activeThreadKey: threadKey,
    // Not a server thread: new turns follow the end instead of anchoring near the top.
    isServerThread: false,
    detailLoaded: false,
    conversationRows: [],
    workRows: [],
    threadStatus: "live",
    activeActivityRun: activityRun,
    activeRunningTurnId: runningRunId,
    timelineEntries: entries,
    timelineAnchorMessageId: null,
    setTimelineAnchor: ignore,
  });
  const scrollToEnd = useStableCallback(() => follow.scrollToEnd(true));
  return (
    <>
      <div
        className="relative min-h-0 flex-1"
        onPointerDownCapture={(event) => {
          if (!event.isPrimary || event.button !== 0) return;
          lockSelectionDuringTimelineDrag(composerSlotRef.current, ownerWindow);
        }}
      >
        <SideThreadsOpenContext value={false}>
          <MessagesTimeline
            {...interactions}
            canOperateThread={canOperateThread}
            listRef={listRef}
            timelineEntries={entries}
            isWorking={isWorking}
            syncing={syncing}
            stale={stale}
            activeTurnStartedAt={workStartedAt}
            latestRun={activityRun}
            runningRunId={runningRunId}
            turnDiffSummaries={NO_TURN_DIFFS}
            runs={projection.runs}
            workflowAgents={deriveWorkflowAgentCounts(projection.subagents)}
            routeThreadKey={threadKey}
            onOpenThread={ignore}
            supportsConversationRollback={false}
            onRevertToTurnCount={ignore}
            isRevertingCheckpoint={false}
            onImageExpand={onImageExpand}
            onFileOpen={onFileOpen}
            onFileDownload={onFileOpen}
            renderHtmlRender={renderHtmlRender}
            turnItemSource={turnItemSource}
            historyControls={historyControls}
            activeThreadEnvironmentId={NO_ENVIRONMENT_ID}
            markdownCwd={undefined}
            resolvedTheme={resolvedTheme}
            timestampFormat="locale"
            workspaceRoot={undefined}
            anchorMessageId={null}
            onAnchorReady={ignore}
            onAnchorSizeChanged={ignore}
            contentInsetEndAdjustment={0}
            emptyPlaceholderInset={0}
            liveFollowEnabled={follow.timelineLiveFollowEnabled}
            onIsAtEndChange={follow.onIsAtEndChangeStable}
            onViewportAttach={follow.attachTimelineViewport}
            onFooterGrow={follow.onTimelineFooterGrowStable}
            footer={renderFooter?.(items) ?? null}
          />
        </SideThreadsOpenContext>
        {follow.showScrollToBottom ? (
          <ScrollToEndButton summary={null} bottom={4} onScrollToEnd={scrollToEnd} />
        ) : null}
      </div>
      <div ref={composerSlotRef} className={cn("contents", TIMELINE_SELECTION_DRAG_LOCK_CLASS)}>
        {children({ activeRunId: runningRunId, scrollToEnd })}
      </div>
    </>
  );
}
