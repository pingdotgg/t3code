import {
  commandDisplayText,
  summarizeRunningCommand,
} from "@t3tools/client-runtime/work-log/command-label";
import { useClientSettings } from "~/hooks/useSettings";
import { TimelinePendingApprovalRow } from "./TimelinePendingApprovalRow";
import {
  type WorkEntryIconName,
  toolGroupSummaryIconName,
  workEntryIconName,
} from "@t3tools/client-runtime/work-log/entry-icon";
import { WorkLogButton, WorkLogList, WorkLogRow } from "./WorkLog";
import type { ToolActivityIcon } from "@t3tools/contracts/providerRuntime";
import type { WorktreeSetupSnapshot } from "@t3tools/contracts/worktreeSetup";
import {
  codexReasoningHeading,
  liveThoughtLine,
  toolGroupSubjects,
  resolveViewedImageAsset,
  workEntriesViewedImagePaths,
} from "@t3tools/client-runtime/work-log/presentation";
import { resolveWorkGroupScrollAnchor } from "@t3tools/client-runtime/work-log/scroll-anchor";
import { useAssetUrls } from "~/assets/assetUrls";
import { useStableCallback } from "~/hooks/useStableCallback";
import { observeResize } from "~/lib/observeResize";
import { tickTextContent } from "~/lib/tickTextContent";
import { Trace, TraceLine, TraceIcon, TraceTitle, TraceIndicator } from "../ui/trace";
import { T, useGT, useMessages, plural, part } from "gt-react";
import { memo, use, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { workEntryDisplayIndicatesToolFailure } from "../../session-logic";
import ChatMarkdown from "../ChatMarkdown";
import { escapeAsterisksOutsideMath } from "~/markdown/wordsHast";
import { assetMediaActionsSource } from "./ChatMarkdownMedia";
import { HourglassIcon, ListChecksIcon, Minimize2Icon, XIcon } from "lucide-react";
import { Button } from "../ui/button";
import { getVirtualizedScrollFadeClassName } from "../ui/scroll-area";
import {
  liveWorkEntryLabel,
  resolveWorkGroupScrollIndex,
  timelineRowSpanIndices,
  workEntryIsVisibleInGroup,
  type MessagesTimelineRow,
} from "./MessagesTimeline.logic";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { WorktreeSetupCard } from "./WorktreeSetupCard";
import { cn } from "~/lib/utils";
import { textDirection, type TextDirection } from "~/textDirection";
import { type TimestampFormat } from "@t3tools/contracts/settings";
import {
  SelectedTimelineRowIdsCtx,
  TimelineRowCtx,
  TimelineRowActivityCtx,
  WorkGroupViewCtx,
  type WorkGroupViewedImage,
  type TimelineWorkEntry,
  type TimelineRow,
} from "./timelineRowContext";
import { ProviderStartingIcon } from "./ProviderStartingIcon";
import { TimelineRowTimestamp, LiveActivityLabel } from "./TimelineRowParts";
import {
  failedToolIconClassName,
  toolActionTint,
  ToolActionLabel,
  toolIconAcceptsTint,
  ToolActivityIconView,
} from "./TimelineToolActivityIcon";
import {
  useThreadReadTarget,
  threadReadLabel,
  ThreadReadLabel,
  SimpleWorkEntryRow,
} from "./TimelineWorkEntryRow";
import {
  sliceThoughtPreviewSource,
  thoughtPreviewDirection,
  thoughtPreviewMarkdown,
} from "./TimelineWorkEntryRow.logic";
import { formatWorkingTimerNow } from "./TimelineWorkGroupRows.logic";
import { useMcpServerIcon } from "./McpServerIconsContext";
import { useCommandSummary } from "../../state/queries";

export const WorkGroupSection = memo(function WorkGroupSection({
  anchorKey,
  groupedEntries,
  isExpandedToolGroup,
  inTrace,
  displayLabel,
}: {
  anchorKey: string;
  groupedEntries: Extract<MessagesTimelineRow, { kind: "work" }>["groupedEntries"];
  isExpandedToolGroup: boolean;
  inTrace?: boolean | undefined;
  displayLabel?: string | undefined;
}) {
  const { workspaceRoot, routeThreadKey } = use(TimelineRowCtx);
  const { isWorking, latestRunId } = use(TimelineRowActivityCtx);
  const gt = useGT();
  const nonEmptyEntries = groupedEntries.filter(
    (entry) => entry.itemType !== "reasoning" || workEntryIsVisibleInGroup(entry),
  );

  if (nonEmptyEntries.length === 0) return null;
  if (
    isExpandedToolGroup &&
    (nonEmptyEntries.length > 3 || workEntriesViewedImagePaths(groupedEntries).length > 0)
  ) {
    return (
      <ExpandedWorkGroupEntries
        key={`${routeThreadKey}:${anchorKey}`}
        anchorKey={anchorKey}
        entries={nonEmptyEntries}
        groupedEntries={groupedEntries}
        workspaceRoot={workspaceRoot}
      />
    );
  }

  const entries = nonEmptyEntries.map((workEntry) => (
    <SimpleWorkEntryRow
      key={workEntry.id}
      workEntry={workEntry}
      workspaceRoot={workspaceRoot}
      running={
        isWorking &&
        workEntry.runId === latestRunId &&
        workEntry.toolLifecycleStatus === "inProgress"
      }
      live={
        isExpandedToolGroup &&
        isWorking &&
        workEntry.runId === latestRunId &&
        showsLiveDetail(workEntry)
      }
      displayLabel={displayLabel}
      groupAnchorKey={anchorKey}
    />
  ));
  return isExpandedToolGroup || inTrace ? (
    <WorkLogList>{entries}</WorkLogList>
  ) : (
    <section aria-label={gt`Activity`}>{entries}</section>
  );
});

function WorkingTimer({ createdAt }: { createdAt: string }) {
  const m = useMessages();
  const { activeThreadEnvironmentId } = use(TimelineRowCtx);
  return (
    <span
      ref={tickTextContent(
        () => formatWorkingTimerNow(createdAt, activeThreadEnvironmentId, m),
        true,
      )}
      className="tabular-nums"
    />
  );
}

const groupedWorkEntryHeight = 32;
const workGroupOverflowAllowance = 2 * groupedWorkEntryHeight;
const workGroupOverflowAllowanceVar = "--work-group-overflow-allowance";

// The thumbnail strip below the group is its own virtualized row, so the gallery an expanded
// entry opens is built from the same entries rather than from the strip's mounted images.
function useWorkGroupViewedImages(
  groupedEntries: ReadonlyArray<TimelineWorkEntry>,
): ReadonlyArray<WorkGroupViewedImage> {
  const { threadRef, workspaceRoot, activeThreadEnvironmentId } = use(TimelineRowCtx);
  const gt = useGT();
  const fallbackName = gt({ context: "fallback name of an image without alt text" })`image`;
  const viewed = threadRef
    ? workEntriesViewedImagePaths(groupedEntries).flatMap((path) => {
        const asset = resolveViewedImageAsset(path, {
          threadId: threadRef.threadId,
          workspaceRoot,
        });
        return asset ? [{ path, asset }] : [];
      })
    : [];
  const environmentId = threadRef?.environmentId ?? activeThreadEnvironmentId;
  const urls = useAssetUrls(
    environmentId,
    viewed.map(({ asset }) => asset.resource),
  );
  return viewed.map(({ path, asset }, index) => {
    const url = urls[index];
    if (!url) return { path, item: null };
    const src = url + asset.srcFragment;
    const name = asset.alt.trim() || fallbackName;
    return {
      path,
      item: {
        src,
        name,
        actionsSource: assetMediaActionsSource({
          environmentId,
          resource: asset.resource,
          kind: "image",
          name: asset.alt || fallbackName,
          src,
          workspaceRoot,
        }),
      },
    };
  });
}

function ExpandedWorkGroupEntries({
  anchorKey,
  entries,
  groupedEntries,
  workspaceRoot,
}: {
  anchorKey: string;
  entries: TimelineWorkEntry[];
  groupedEntries: ReadonlyArray<TimelineWorkEntry>;
  workspaceRoot: string | undefined;
}) {
  const { workGroupViewState: viewState, onToggleWorkEntry } = use(TimelineRowCtx);
  const gt = useGT();
  const [initialScrollIndex] = useState(() =>
    resolveWorkGroupScrollIndex(entries, viewState.scrollPositions.get(anchorKey)),
  );
  const [restoringPosition, setRestoringPosition] = useState(initialScrollIndex !== undefined);
  const alwaysRenderIndices = [
    // Measure the restored row even when an intra-row offset puts its
    // estimated bounds outside the list's small bootstrap render window.
    ...(restoringPosition && initialScrollIndex ? [initialScrollIndex.index] : []),
    ...timelineRowSpanIndices(entries, use(SelectedTimelineRowIdsCtx)),
  ];
  const listRef = useRef<LegendListRef>(null);
  const [expandedContentHeight, setExpandedContentHeight] = useState(0);
  const [fades, setFades] = useState({ top: false, bottom: false, viewportHeight: 0 });
  const { isWorking, latestRunId } = use(TimelineRowActivityCtx);
  const liveGroup = isWorking && latestRunId !== null && entries.at(-1)?.runId === latestRunId;
  const viewedImages = useWorkGroupViewedImages(groupedEntries);
  const groupView = {
    state: viewState,
    viewedImages,
    onToggleEntry: () => onToggleWorkEntry(anchorKey),
  };
  const updateScrollFades = useStableCallback(() => {
    const element = listRef.current?.getScrollableNode();
    if (!element) return;
    const distanceFromEnd = element.scrollHeight - element.clientHeight - element.scrollTop;
    const viewportHeight = element.clientHeight;
    const top = element.scrollTop > 1;
    const bottom = distanceFromEnd > 1;
    setFades((previous) =>
      previous.top === top &&
      previous.bottom === bottom &&
      previous.viewportHeight === viewportHeight
        ? previous
        : { top, bottom, viewportHeight },
    );
  });

  const handleScroll = () => {
    const state = listRef.current?.getState();
    const position = state && resolveWorkGroupScrollAnchor(state);
    const element = listRef.current?.getScrollableNode();
    if (
      liveGroup &&
      element &&
      element.scrollHeight - element.clientHeight - element.scrollTop <= 4
    ) {
      viewState.scrollPositions.delete(anchorKey);
    } else if (position) {
      viewState.scrollPositions.set(anchorKey, {
        entryId: position.rowId,
        offset: position.offsetWithinRow,
      });
    }
    updateScrollFades();
  };

  const handleLoad = () => {
    const list = listRef.current;
    const element = list?.getScrollableNode();
    if (initialScrollIndex && list && element) {
      // Bootstrap can report the restored target before the DOM has applied it.
      // Reconcile once at load, before releasing the measured anchor row.
      const offset = Math.max(
        0,
        Math.min(list.getState().scroll, element.scrollHeight - element.clientHeight),
      );
      if (Math.abs(element.scrollTop - offset) > 1) {
        void list.scrollToOffset({ offset, animated: false });
      }
    }
    setRestoringPosition(false);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the list and its content to set the height limit and scroll fades
  useLayoutEffect(() => {
    const element = listRef.current?.getScrollableNode();
    if (!element) return;
    let hasAllowance = false;
    const setAllowance = (allowed: boolean) => {
      hasAllowance = allowed;
      element.style.setProperty(
        workGroupOverflowAllowanceVar,
        `${allowed ? workGroupOverflowAllowance : 0}px`,
      );
    };
    const overflow = () => element.scrollHeight - element.clientHeight;
    const updateLayout = () => {
      // Fractional zoom can round scrollHeight 1px above clientHeight on content that fits.
      if (!hasAllowance && overflow() <= workGroupOverflowAllowance - 1) setAllowance(true);
      // Content can measure taller with the allowance than without it, so it is checked once
      // applied; otherwise each resize it causes would undo it and the list would never settle.
      if (hasAllowance && overflow() > 1) setAllowance(false);
      updateScrollFades();
    };
    updateLayout();
    const content = element.firstElementChild;
    return observeResize(content ? [element, content] : element, updateLayout);
  }, [updateScrollFades]);

  const renderEntry = ({ item }: { item: TimelineWorkEntry }) => (
    <div className="min-h-8 pb-2">
      <SimpleWorkEntryRow
        key={item.id}
        workEntry={item}
        workspaceRoot={workspaceRoot}
        running={
          isWorking && item.runId === latestRunId && item.toolLifecycleStatus === "inProgress"
        }
        live={isWorking && item.runId === latestRunId && showsLiveDetail(item)}
      />
    </div>
  );

  const updateExpandedContentHeight = () => {
    const state = listRef.current?.getState();
    let height = 0;
    for (const [entryId, open] of viewState.entryDisclosures) {
      if (!open || state?.indexByKey(entryId) === undefined) continue;
      height += Math.max(
        0,
        (state.sizes.get(entryId) ?? groupedWorkEntryHeight) - groupedWorkEntryHeight,
      );
    }
    setExpandedContentHeight(height);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads expanded row sizes from LegendList's measured state after layout
  useLayoutEffect(updateExpandedContentHeight, [entries, updateExpandedContentHeight]);

  return (
    <WorkGroupViewCtx value={groupView}>
      <WorkLogList>
        <LegendList
          ref={listRef}
          data={entries}
          extraData={workspaceRoot}
          keyExtractor={workEntryKey}
          renderItem={renderEntry}
          estimatedItemSize={groupedWorkEntryHeight}
          drawDistance={240}
          recycleItems
          {...(initialScrollIndex ? { initialScrollIndex } : {})}
          initialScrollAtEnd={liveGroup && initialScrollIndex === undefined}
          maintainScrollAtEnd={liveGroup && !restoringPosition}
          maintainScrollAtEndThreshold={4 / Math.max(1, fades.viewportHeight)}
          {...(alwaysRenderIndices.length > 0
            ? { alwaysRender: { indices: alwaysRenderIndices } }
            : {})}
          maintainVisibleContentPosition
          onLoad={handleLoad}
          onScroll={handleScroll}
          onLayout={updateScrollFades}
          onItemSizeChanged={updateExpandedContentHeight}
          tabIndex={0}
          role="region"
          aria-label={gt`Tool calls`}
          aria-keyshortcuts="Space Shift+Space"
          data-tool-group-scroll
          style={{
            maxHeight: `calc(min(18rem, 50dvh) + ${expandedContentHeight}px + var(${workGroupOverflowAllowanceVar}, 0px))`,
          }}
          className={cn(
            "scrollbar-gutter-stable scroll-py-6 overflow-x-hidden rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
            getVirtualizedScrollFadeClassName(fades),
          )}
        />
      </WorkLogList>
    </WorkGroupViewCtx>
  );
}

const workEntryKey = (entry: TimelineWorkEntry) => entry.id;

export function WorkDisclosure({
  running = false,
  expanded,
  loading,
  onToggle,
  agents,
  label,
  headline,
}: {
  headline?: string | undefined;
  running?: boolean;
  expanded: boolean;
  loading?: boolean;
  onToggle: () => void;
  agents: Extract<TimelineRow, { kind: "turn-fold" }>["agents"];
  label: ReactNode;
}) {
  const gt = useGT();
  const count = agents?.running ?? 0;
  return (
    <button
      type="button"
      aria-expanded={expanded}
      data-scroll-anchor-ignore
      onClick={onToggle}
      aria-busy={loading}
      className="flex min-h-7 min-w-0 cursor-pointer items-center gap-1 rounded-md px-1 text-start font-medium text-muted-foreground tabular-nums select-none hover:bg-foreground/[0.045] hover:text-foreground motion-safe:transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
    >
      <TraceLine>
        <TraceIcon>
          <ListChecksIcon />
        </TraceIcon>
        <TraceTitle>
          <LiveActivityLabel active={running}>
            {label}
            {!expanded && count > 0 ? (
              <>
                {" "}
                ·{" "}
                {gt`${plural({ count }, { one: part`${{ count }} active agent`, other: part`${{ count }} active agents` })}`}
              </>
            ) : null}
          </LiveActivityLabel>
        </TraceTitle>
      </TraceLine>
      <TraceIndicator expanded={expanded} />
      {headline && !expanded ? (
        <span dir="auto" className="ms-1 truncate text-start text-xs">
          {headline}
        </span>
      ) : null}
    </button>
  );
}

export function WorkingTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "working" }> }) {
  const { onToggleWorkGroup } = use(TimelineRowCtx);
  const { isCompacting, isPreparingWorktree, backgroundWorktreeSetup } =
    use(TimelineRowActivityCtx);
  const compacting = row.compacting === true || isCompacting;
  const label = isPreparingWorktree ? (
    <T>Setting up worktree…</T>
  ) : compacting ? (
    <CompactingLabel createdAt={row.createdAt} />
  ) : row.createdAt ? (
    <T>
      Working for <WorkingTimer createdAt={row.createdAt} />
    </T>
  ) : (
    <T>Working...</T>
  );
  const agents = row.agents;
  return (
    <Trace>
      <div
        className={cn(
          "flex min-w-0 gap-2 text-sm leading-relaxed text-muted-foreground tabular-nums",
          agents ? "min-h-6 items-center" : "h-6 items-baseline px-1",
        )}
      >
        {agents ? (
          <WorkDisclosure
            running
            label={label}
            expanded={agents.expanded}
            agents={agents}
            onToggle={() => onToggleWorkGroup(agents.groupId, row.id)}
          />
        ) : (
          <TraceLine status="running">
            <TraceIcon>
              <ListChecksIcon />
            </TraceIcon>
            <TraceTitle>
              <LiveActivityLabel active>{label}</LiveActivityLabel>
            </TraceTitle>
          </TraceLine>
        )}
        {backgroundWorktreeSetup ? (
          <BackgroundWorktreeSetupChip snapshot={backgroundWorktreeSetup} />
        ) : null}
      </div>
    </Trace>
  );
}

function BackgroundWorktreeSetupChip({ snapshot }: { snapshot: WorktreeSetupSnapshot }) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const terminalId = snapshot.setupScript?.terminalId ?? null;
  const openTerminal = ctx.onOpenWorktreeSetupTerminal;
  const onOpenTerminal = openTerminal && terminalId ? () => openTerminal(terminalId) : null;
  const scriptName = snapshot.setupScript?.name ?? gt`Setup script`;
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            variant="ghost-muted"
            size="micro"
            className="ml-auto min-w-0 shrink-0"
            aria-label={gt`Background setup is still running: ${{ scriptName }}. Show setup progress.`}
          />
        }
      >
        <HourglassIcon aria-hidden className="size-3 shrink-0" />
        <span className="truncate">
          <T>Background setup</T>
        </span>
      </PopoverTrigger>
      <PopoverPopup side="bottom" align="end" width="lg" padding="compact">
        <WorktreeSetupCard
          environmentId={ctx.activeThreadEnvironmentId}
          snapshot={snapshot}
          embedded
          onCancel={null}
          onWorkLocally={null}
          onOpenTerminal={onOpenTerminal}
        />
      </PopoverPopup>
    </Popover>
  );
}

function CompactingLabel({ createdAt }: { createdAt: string | null }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <Minimize2Icon aria-hidden="true" className="size-3" />
      {createdAt ? (
        <span>
          <T>
            Compacting for <WorkingTimer createdAt={createdAt} />
          </T>
        </span>
      ) : (
        <T>Compacting…</T>
      )}
    </span>
  );
}

export function ThinkingTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "thinking" }> }) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const m = useMessages();
  const {
    isCompacting,
    isPreparingWorktree,
    liveAnswerPreview,
    providerStartingLabel,
    providerStarting,
  } = use(TimelineRowActivityCtx);
  if (isPreparingWorktree || isCompacting) return <WorkLogRow label="" />;
  // A failed group keeps this disclosure while an approval waits, but nothing is thinking then.
  const live = ctx.pendingApprovals.size === 0;
  const label =
    (providerStartingLabel === null ? null : m(providerStartingLabel)) ??
    row.label ??
    liveAnswerPreview ??
    gt`Thinking`;
  const activity = (
    <LiveActivityRow
      label={label}
      dir={textDirection(label)}
      iconName={row.label === undefined ? "brain" : "bot"}
      iconNode={
        providerStarting === null ? undefined : (
          <ProviderStartingIcon
            environmentId={ctx.activeThreadEnvironmentId ?? null}
            instanceId={providerStarting.instanceId}
            driver={providerStarting.driver}
          />
        )
      }
      active={live}
      expanded={row.groupId === undefined ? undefined : row.expanded === true}
    />
  );
  const { groupId } = row;
  if (groupId === undefined) return activity;
  return (
    <button
      type="button"
      className="group/live-work flex min-h-6 w-full max-w-full cursor-pointer items-center rounded-md text-start hover:bg-foreground/[0.035] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
      aria-expanded={row.expanded === true}
      onClick={() => ctx.onToggleWorkGroup(groupId, row.id)}
    >
      {activity}
    </button>
  );
}

function ActivityCount({ count }: { count: number }) {
  return (
    <span
      key={count}
      className="inline-flex min-w-5 shrink-0 justify-center rounded-md bg-foreground/[0.065] px-1.5 py-px text-xs font-medium text-muted-foreground tabular-nums motion-safe:animate-step-in"
    >
      {count}
    </span>
  );
}

function LiveActivityRow({
  count,
  label,
  dir,
  iconName,
  iconNode,
  toolIcon,
  failed = false,
  active = false,
  expanded,
}: {
  label: ReactNode;
  count?: number;
  /** The direction of a label the agent wrote. */
  dir?: TextDirection | undefined;
  iconName?: WorkEntryIconName;
  /** Replaces the named icon. */
  iconNode?: ReactNode;
  toolIcon?: ToolActivityIcon | undefined;
  failed?: boolean;
  active?: boolean;
  expanded?: boolean | undefined;
}) {
  const highlighted = active && !failed;
  const gt = useGT();
  const showTrailingFailureMark =
    failed && iconName !== undefined && !toolIconAcceptsTint(toolIcon);

  return (
    <WorkLogRow
      icon={
        iconName ? (
          <span
            className={cn(
              "flex size-4 items-center justify-center",
              failed
                ? failedToolIconClassName
                : highlighted
                  ? "text-foreground"
                  : toolActionTint(iconName),
            )}
            role={failed ? "img" : undefined}
            aria-label={failed ? gt`Tool call failed` : undefined}
          >
            {iconNode ? (
              <span className={cn("flex", !highlighted && "opacity-70")}>{iconNode}</span>
            ) : (
              <ToolActivityIconView
                icon={toolIcon}
                fallbackName={iconName}
                className="block size-4 shrink-0 stroke-2"
                muted={!highlighted && !failed}
              />
            )}
          </span>
        ) : null
      }
      label={
        <span className="block truncate" dir={dir}>
          <LiveActivityLabel active={highlighted}>{label}</LiveActivityLabel>
        </span>
      }
      trailing={
        <>
          {showTrailingFailureMark ? (
            <XIcon aria-hidden className={cn("size-3 shrink-0", failedToolIconClassName)} />
          ) : null}
          {count !== undefined && count > 1 ? <ActivityCount count={count} /> : null}
          {expanded !== undefined ? <TraceIndicator expanded={expanded} /> : null}
        </>
      }
    />
  );
}

function showsLiveDetail(entry: TimelineWorkEntry) {
  const item = entry.projectedItem?.item;
  return (
    entry.toolLifecycleStatus === "inProgress" &&
    ((item?.type === "command_execution" && !!item.input.trim()) ||
      (entry.itemType === "reasoning" && !!entry.detail?.trim()))
  );
}

export function LiveWorkEntryTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "work-live" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const serverIcon = useMcpServerIcon(row.entry.toolSource?.key);
  const gt = useGT();
  const m = useMessages();
  const threadTarget = useThreadReadTarget(
    row.entry,
    ctx.activeThreadEnvironmentId,
    ctx.threadRef !== null,
  );
  const label = liveWorkEntryLabel(row.entry, ctx.workspaceRoot, row.active, m, ctx.windowsHost);
  const threadLabel = threadReadLabel(label, row.entry, threadTarget, m);

  const summarize = useClientSettings((settings) => settings.summarizeRunningCommands);
  const item = row.entry.projectedItem?.item;
  const commandItem = item?.type === "command_execution" && item.input.trim() ? item : null;
  const liveCommandSummary = useCommandSummary(
    summarize &&
      !row.expanded &&
      ctx.turnItemSource === undefined &&
      row.groupedEntries.length > 1 &&
      commandItem !== null &&
      row.entry.projectedItem !== undefined
      ? {
          command: commandItem.input,
          description: commandItem.description,
          environmentId: ctx.activeThreadEnvironmentId,
          threadId: row.entry.projectedItem.sourceThreadId,
          itemId: row.entry.projectedItem.sourceItemId,
        }
      : null,
  );
  const pendingApproval =
    item?.type === "approval_request" ? ctx.pendingApprovals.get(item.requestId) : undefined;
  if (pendingApproval) return <TimelinePendingApprovalRow approval={pendingApproval} />;

  const failed = workEntryDisplayIndicatesToolFailure(row.entry);
  const count = row.groupedEntries.length;
  if (row.expanded) {
    return (
      <WorkLogButton
        aria-expanded
        onClick={() => ctx.onToggleWorkGroup(row.groupId, row.id)}
        icon={<ListChecksIcon />}
        label={
          <span className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 font-medium text-foreground">{gt`Tool calls`}</span>
            <ActivityCount count={count} />
            <bdi dir="ltr" className="truncate font-mono text-xs text-muted-foreground">
              {toolGroupSubjects(row.groupedEntries)}
            </bdi>
          </span>
        }
      />
    );
  }
  if (
    count <= 1 &&
    item &&
    (row.active || failed || item.type === "reasoning" || item.type === "command_execution")
  ) {
    return (
      <WorkLogList>
        <SimpleWorkEntryRow
          key={row.entry.id}
          workEntry={row.entry}
          workspaceRoot={ctx.workspaceRoot}
          groupAnchorKey={row.id}
          running={row.active && row.entry.toolLifecycleStatus === "inProgress"}
          live={row.active && item.type === "reasoning" && showsLiveDetail(row.entry)}
        />
      </WorkLogList>
    );
  }
  const heading = codexReasoningHeading(item, row.entry.detail);
  if (heading) {
    return (
      <WorkLogButton
        aria-expanded={false}
        onClick={() => ctx.onToggleWorkGroup(row.groupId, row.id)}
        icon={null}
        label={<LiveActivityLabel active={row.active}>{heading}</LiveActivityLabel>}
      />
    );
  }
  const command = item?.type === "command_execution" && item.input.trim() ? item.input : null;
  const thoughtLine =
    row.thought && row.entry.itemType === "reasoning"
      ? liveThoughtLine(row.thought.detail ?? "", sliceThoughtPreviewSource)
      : "";
  const thoughtIsStatus = thoughtLine !== "" && row.entry === row.thought;
  const thoughtPreview =
    !thoughtIsStatus && row.entry.itemType === "reasoning"
      ? sliceThoughtPreviewSource(row.entry.detail ?? label)
      : null;

  return (
    <button
      type="button"
      className={cn(
        "group/live-work flex w-full max-w-full cursor-pointer rounded-md text-start hover:bg-foreground/[0.035] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
        thoughtLine ? "flex-col items-start" : "min-h-6 items-center",
      )}
      aria-label={
        failed
          ? gt`${{ label: `${thoughtLine ? `${thoughtLine} ` : ""}${threadLabel?.text ?? label}` }}, tool call failed`
          : undefined
      }
      aria-expanded={row.expanded}
      onClick={() => ctx.onToggleWorkGroup(row.groupId, row.id)}
    >
      {thoughtLine ? (
        <WorkLogRow
          icon={
            <span className="flex size-4 items-center justify-center text-icon-muted">
              <ToolActivityIconView
                icon={undefined}
                fallbackName="brain"
                className="block size-4 shrink-0 stroke-2"
                muted
              />
            </span>
          }
          label={
            <span className="line-clamp-4 w-fit text-start" dir={textDirection(thoughtLine)}>
              <ChatMarkdown
                inline
                text={escapeAsterisksOutsideMath(thoughtLine)}
                cwd={ctx.markdownCwd}
                parseRawHtml={false}
                extensions={thoughtPreviewMarkdown(gt`Thought`, "text")}
              />
            </span>
          }
          wrapLabel
        />
      ) : null}
      <LiveActivityRow
        count={count}
        label={
          command ? (
            summarize ? (
              summarizeRunningCommand(
                command,
                m,
                liveCommandSummary ?? commandItem?.description ?? undefined,
              )
            ) : (
              <bdi dir="ltr" className="font-mono">
                {commandDisplayText(command)}
              </bdi>
            )
          ) : thoughtIsStatus ? (
            row.active ? (
              gt`Thinking`
            ) : (
              gt`Thought`
            )
          ) : thoughtPreview !== null ? (
            <ChatMarkdown
              inline
              text={thoughtPreview}
              cwd={ctx.markdownCwd}
              parseRawHtml={false}
              extensions={
                row.active
                  ? thoughtPreviewMarkdown(gt`Thinking`)
                  : thoughtPreviewMarkdown(gt`Thought`)
              }
            />
          ) : threadLabel ? (
            <ThreadReadLabel label={threadLabel} linked={false} />
          ) : row.entry.itemType === "dynamic_tool" || row.entry.itemType === "web_search" ? (
            <ToolActionLabel label={label} />
          ) : (
            label
          )
        }
        dir={thoughtPreview === null ? undefined : thoughtPreviewDirection(thoughtPreview)}
        iconName={workEntryIconName(row.entry)}
        toolIcon={row.entry.toolIcon ?? row.entry.toolSource?.icon ?? serverIcon}
        failed={failed}
        active={row.active}
        expanded={row.expanded}
      />
    </button>
  );
}

export function WorkGroupToggleTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "work-toggle" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const serverIcon = useMcpServerIcon(row.toolSourceKey);
  return (
    <ChainOfThoughtHeader
      label={row.summary}
      subjects={row.subjects}
      iconName={row.toolSurface ?? toolGroupSummaryIconName(row.summaryKind)}
      toolIcon={row.toolIcon ?? serverIcon}
      failed={row.hasFailure}
      expanded={row.expanded}
      createdAt={row.createdAt}
      timestampFormat={ctx.timestampFormat}
      onToggle={() => ctx.onToggleWorkGroup(row.groupId, row.id)}
    />
  );
}

function ChainOfThoughtHeader(props: {
  label: string;
  subjects?: string | undefined;
  iconName: WorkEntryIconName;
  toolIcon?: ToolActivityIcon | undefined;
  failed?: boolean | undefined;
  expanded: boolean;
  createdAt: string;
  timestampFormat: TimestampFormat;
  onToggle: () => void;
}) {
  const gt = useGT();
  return (
    <WorkLogButton
      aria-label={props.failed ? gt`${{ label: props.label }}, tool call failed` : props.label}
      aria-description={props.subjects}
      aria-expanded={props.expanded}
      onClick={props.onToggle}
      icon={
        <ToolActivityIconView
          icon={props.toolIcon}
          fallbackName={props.iconName}
          className={cn(
            "size-4 shrink-0 stroke-2",
            props.failed ? failedToolIconClassName : toolActionTint(props.iconName),
          )}
          muted={!props.failed}
        />
      }
      label={
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="truncate font-medium text-foreground/85">{props.label}</span>
          {props.subjects ? (
            <bdi dir="ltr" className="max-w-1/2 truncate font-mono text-xs text-muted-foreground">
              {props.subjects}
            </bdi>
          ) : null}
        </span>
      }
      trailing={
        <TimelineRowTimestamp createdAt={props.createdAt} timestampFormat={props.timestampFormat} />
      }
    />
  );
}
