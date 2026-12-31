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
  liveThoughtLine,
  resolveViewedImageAsset,
  workEntriesViewedImagePaths,
} from "@t3tools/client-runtime/work-log/presentation";
import { resolveWorkGroupScrollAnchor } from "@t3tools/client-runtime/work-log/scroll-anchor";
import { useAssetUrls } from "~/assets/assetUrls";
import { useStableCallback } from "~/hooks/useStableCallback";
import { observeResize } from "~/lib/observeResize";
import { tickTextContent } from "~/lib/tickTextContent";
import { observeVisibleAnimation } from "../../lib/visibleAnimation";
import { T, useGT, useMessages, plural, part } from "gt-react";
import { memo, use, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { workEntryDisplayIndicatesToolFailure } from "../../session-logic";
import ChatMarkdown from "../ChatMarkdown";
import { escapeAsterisksOutsideMath } from "~/markdown/wordsHast";
import { assetMediaActionsSource } from "./ChatMarkdownMedia";
import { ChevronDownIcon, ChevronRightIcon, Minimize2Icon, PlayIcon, XIcon } from "lucide-react";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { getVirtualizedScrollFadeClassName } from "../ui/scroll-area";
import {
  liveWorkEntryLabel,
  resolveWorkGroupScrollIndex,
  shouldFollowWorkGroupAppend,
  timelineRowSpanIndices,
  workEntryIsVisibleInGroup,
  type MessagesTimelineRow,
} from "./MessagesTimeline.logic";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Spinner } from "../ui/spinner";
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
import { TimelineRowTimestamp, ActivityShimmerOverlay } from "./TimelineRowParts";
import {
  failedToolIconClassName,
  toolIconAcceptsTint,
  ToolActivityIconView,
} from "./TimelineToolActivityIcon";
import {
  useThreadReadTarget,
  threadReadLabel,
  ThreadReadLabel,
  ReasoningTraceContent,
  SimpleWorkEntryRow,
} from "./TimelineWorkEntryRow";
import {
  sliceThoughtPreviewSource,
  thoughtPreviewDirection,
  thoughtPreviewMarkdown,
} from "./TimelineWorkEntryRow.logic";
import { formatWorkingTimerNow } from "./TimelineWorkGroupRows.logic";
import { useMcpServerIcon } from "./McpServerIconsContext";

export const WorkGroupSection = memo(function WorkGroupSection({
  anchorKey,
  groupedEntries,
  isExpandedToolGroup,
  displayLabel,
}: {
  anchorKey: string;
  groupedEntries: Extract<MessagesTimelineRow, { kind: "work" }>["groupedEntries"];
  isExpandedToolGroup: boolean;
  displayLabel?: string | undefined;
}) {
  const { workspaceRoot, routeThreadKey } = use(TimelineRowCtx);
  const gt = useGT();
  const nonEmptyEntries = groupedEntries.filter(
    (entry) => entry.itemType !== "reasoning" || workEntryIsVisibleInGroup(entry),
  );

  if (nonEmptyEntries.length === 0) return null;
  if (isExpandedToolGroup && nonEmptyEntries.every((entry) => entry.itemType === "reasoning")) {
    return <ReasoningTraceContent entries={nonEmptyEntries} />;
  }
  if (isExpandedToolGroup) {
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

  return (
    <section aria-label={gt`Activity`}>
      {nonEmptyEntries.map((workEntry) => (
        <SimpleWorkEntryRow
          key={workEntry.id}
          workEntry={workEntry}
          workspaceRoot={workspaceRoot}
          displayLabel={displayLabel}
          groupAnchorKey={anchorKey}
        />
      ))}
    </section>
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

const groupedWorkEntryHeight = 28;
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
  const [appendState, setAppendState] = useState({ entries, follow: false });
  // Capture the pre-change edge once per incoming array, before new layout
  // metrics arrive. Edge/viewport changes never turn a status update into a follow.
  if (appendState.entries !== entries) {
    setAppendState({
      entries,
      follow:
        fades.viewportHeight > 0 &&
        shouldFollowWorkGroupAppend(appendState.entries, entries, fades.bottom ? Infinity : 0),
    });
  }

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
    if (position) {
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
    <div className="min-h-7">
      <SimpleWorkEntryRow key={item.id} workEntry={item} workspaceRoot={workspaceRoot} />
    </div>
  );

  const updateExpandedContentHeight = () => {
    const state = listRef.current?.getState();
    let height = 0;
    for (const entryId of viewState.expandedEntries) {
      if (state?.indexByKey(entryId) === undefined) continue;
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
          maintainScrollAtEnd={
            appendState.follow ? { animated: false, on: { dataChange: true } } : false
          }
          maintainScrollAtEndThreshold={1 / Math.max(1, fades.viewportHeight)}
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
  expanded,
  loading,
  onToggle,
  agents,
  label,
}: {
  expanded: boolean;
  loading?: boolean;
  onToggle: () => void;
  agents: Extract<TimelineRow, { kind: "turn-fold" }>["agents"];
  label: ReactNode;
}) {
  const gt = useGT();
  const count = agents?.running ?? 0;
  const Chevron = expanded ? ChevronDownIcon : ChevronRightIcon;
  return (
    <button
      type="button"
      aria-expanded={expanded}
      data-scroll-anchor-ignore
      onClick={onToggle}
      aria-busy={loading}
      className="flex min-w-0 cursor-pointer select-none items-center gap-1 rounded-md px-1 text-sm leading-relaxed text-muted-foreground tabular-nums transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
    >
      <span>
        {label}
        {!expanded && count > 0 ? (
          <>
            {" "}
            ·{" "}
            {gt`${plural({ count }, { one: part`${{ count }} active agent`, other: part`${{ count }} active agents` })}`}
          </>
        ) : null}
      </span>
      <Chevron className="size-3.5 shrink-0" />
    </button>
  );
}

export function WorkingTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "working" }> }) {
  const { onToggleWorkGroup } = use(TimelineRowCtx);
  const { isCompacting, isPreparingWorktree, backgroundWorktreeSetup } =
    use(TimelineRowActivityCtx);
  const compacting = row.compacting === true || isCompacting;
  const shimmer = isPreparingWorktree || compacting;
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
    <div className="border-b border-border/60 pb-2 pt-1 select-none">
      <div
        className={cn(
          "flex min-w-0 gap-2 text-sm leading-relaxed text-muted-foreground tabular-nums",
          agents ? "min-h-6 items-center" : "h-6 items-baseline px-1",
        )}
      >
        {agents ? (
          <WorkDisclosure
            label={label}
            expanded={agents.expanded}
            agents={agents}
            onToggle={() => onToggleWorkGroup(agents.groupId, row.id)}
          />
        ) : (
          <span
            ref={shimmer ? observeVisibleAnimation : undefined}
            className="relative shrink-0 overflow-hidden whitespace-nowrap"
          >
            {label}
            {shimmer ? <ActivityShimmerOverlay>{label}</ActivityShimmerOverlay> : null}
          </span>
        )}
        {backgroundWorktreeSetup ? (
          <BackgroundWorktreeSetupChip snapshot={backgroundWorktreeSetup} />
        ) : null}
      </div>
    </div>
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
        <Spinner className="size-3 shrink-0" />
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

export function TimelineStopGenerationButton({
  disabled = false,
  pending = false,
  shortcutLabel = null,
  onInterrupt,
}: {
  disabled?: boolean;
  pending?: boolean;
  shortcutLabel?: string | null;
  onInterrupt: () => void;
}) {
  const gt = useGT();
  const inactive = disabled || pending;
  const button = (
    <Button
      variant="destructive"
      size="sm-pill"
      disabled={inactive}
      onClick={() => {
        if (!inactive) onInterrupt();
      }}
      aria-label={pending ? gt`Stopping` : gt`Stop generation`}
    >
      {pending ? (
        <Spinner className="size-3 shrink-0" aria-hidden="true" />
      ) : (
        <svg
          className="size-3"
          width="12"
          height="12"
          viewBox="0 0 12 12"
          fill="currentColor"
          aria-hidden="true"
        >
          <rect x="2" y="2" width="8" height="8" rx="1.5" />
        </svg>
      )}
      <span>{pending ? gt`Stopping` : gt`Stop`}</span>
    </Button>
  );
  if (shortcutLabel === null || pending) return button;
  return (
    <SharedTooltipTrigger
      render={<span className="inline-flex" />}
      label={gt`Interrupt (${{ shortcut: shortcutLabel }})`}
    >
      {button}
    </SharedTooltipTrigger>
  );
}

export function TimelineResumeThreadButton({
  action = "resume",
  disabled = false,
  onResume,
}: {
  action?: "resume" | "continue";
  disabled?: boolean;
  onResume: () => void;
}) {
  const gt = useGT();
  const isContinue = action === "continue";
  return (
    <Button
      variant="info"
      size="sm-pill"
      disabled={disabled}
      onClick={() => {
        if (!disabled) onResume();
      }}
      aria-label={isContinue ? gt`Continue thread` : gt`Resume thread`}
    >
      <PlayIcon className="size-3.5 fill-current" aria-hidden="true" />
      <span>{isContinue ? gt`Continue` : gt`Resume`}</span>
    </Button>
  );
}

/** Where the timeline footer shows Stop or Resume when no row holds it inline. */
export function TimelineThreadActionSlot() {
  return use(TimelineRowActivityCtx).footerThreadAction;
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
    inlineStopRowId,
    onInterrupt,
    stopPending,
    stopShortcutLabel,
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
      shimmer={live}
    />
  );
  const { groupId } = row;
  const content =
    groupId === undefined ? (
      activity
    ) : (
      <button
        type="button"
        className="group/live-work flex min-h-6 min-w-0 flex-1 max-w-full cursor-pointer items-center rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
        aria-expanded={row.expanded === true}
        onClick={() => ctx.onToggleWorkGroup(groupId, row.id)}
      >
        {activity}
      </button>
    );
  const showInlineStop = inlineStopRowId === row.id && onInterrupt !== null;
  if (!showInlineStop) return content;
  return (
    <div className="flex min-w-0 items-center justify-between gap-2 pb-9">
      <div className="min-w-0 flex-1">{content}</div>
      <TimelineStopGenerationButton
        disabled={!ctx.canOperateThread}
        pending={stopPending}
        shortcutLabel={stopShortcutLabel}
        onInterrupt={onInterrupt}
      />
    </div>
  );
}

function LiveActivityRow({
  label,
  dir,
  iconName,
  iconNode,
  toolIcon,
  failed = false,
  active = false,
  shimmer = false,
}: {
  label: ReactNode;
  /** The direction of a label the agent wrote. */
  dir?: TextDirection | undefined;
  iconName?: WorkEntryIconName;
  /** Replaces the named icon. */
  iconNode?: ReactNode;
  toolIcon?: ToolActivityIcon | undefined;
  failed?: boolean;
  active?: boolean;
  shimmer?: boolean;
}) {
  const animated = active && !failed;
  const showShimmer = animated && shimmer;
  return (
    <div
      ref={animated ? observeVisibleAnimation : undefined}
      className="relative min-h-6 w-fit max-w-full min-w-0 overflow-hidden rounded-md text-sm leading-relaxed"
    >
      <LiveActivityContent
        label={label}
        dir={dir}
        iconName={iconName}
        iconNode={iconNode}
        toolIcon={toolIcon}
        failed={failed}
        announceFailure={failed}
        active={animated && !shimmer}
      />
      {showShimmer ? (
        <ActivityShimmerOverlay>
          <LiveActivityContent
            label={label}
            dir={dir}
            iconName={iconName}
            iconNode={iconNode}
            toolIcon={toolIcon}
            highlighted
          />
        </ActivityShimmerOverlay>
      ) : null}
    </div>
  );
}

function LiveActivityContent({
  label,
  dir,
  iconName,
  iconNode,
  toolIcon,
  failed = false,
  announceFailure = false,
  active = false,
  highlighted = false,
}: {
  label: ReactNode;
  dir?: TextDirection | undefined;
  iconName: WorkEntryIconName | undefined;
  iconNode?: ReactNode;
  toolIcon?: ToolActivityIcon | undefined;
  failed?: boolean;
  announceFailure?: boolean;
  active?: boolean;
  highlighted?: boolean;
}) {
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
                  : "text-icon-muted",
            )}
            role={announceFailure ? "img" : undefined}
            aria-label={announceFailure ? gt`Tool call failed` : undefined}
          >
            {iconNode ? (
              <span className={cn("flex", !highlighted && "opacity-70")}>{iconNode}</span>
            ) : (
              <ToolActivityIconView
                icon={toolIcon}
                fallbackName={iconName}
                className="block size-4 shrink-0 stroke-2"
                muted={!highlighted}
              />
            )}
          </span>
        ) : null
      }
      label={
        <span
          className={cn(
            "block truncate",
            highlighted && "text-foreground",
            active && "live-tool-shine relative",
          )}
          dir={dir}
        >
          {label}
          {active ? (
            <ActivityShimmerOverlay className="truncate">{label}</ActivityShimmerOverlay>
          ) : null}
        </span>
      }
      trailing={
        showTrailingFailureMark ? (
          <XIcon aria-hidden className={cn("size-3 shrink-0", failedToolIconClassName)} />
        ) : null
      }
    />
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
  const { inlineStopRowId, onInterrupt, stopPending, stopShortcutLabel } =
    use(TimelineRowActivityCtx);
  const threadTarget = useThreadReadTarget(
    row.entry,
    ctx.activeThreadEnvironmentId,
    ctx.threadRef !== null,
  );
  const label = liveWorkEntryLabel(row.entry, ctx.workspaceRoot, row.active, m, ctx.windowsHost);
  const threadLabel = threadReadLabel(label, row.entry, threadTarget, m);

  const item = row.entry.projectedItem?.item;
  const pendingApproval =
    item?.type === "approval_request" ? ctx.pendingApprovals.get(item.requestId) : undefined;
  if (pendingApproval) return <TimelinePendingApprovalRow approval={pendingApproval} />;

  const failed = workEntryDisplayIndicatesToolFailure(row.entry);
  const thoughtLine =
    row.thought && !row.expanded
      ? liveThoughtLine(row.thought.detail ?? "", sliceThoughtPreviewSource)
      : "";
  const thoughtIsStatus = thoughtLine !== "" && row.entry === row.thought;
  const thoughtPreview =
    !thoughtIsStatus && row.entry.itemType === "reasoning"
      ? sliceThoughtPreviewSource(row.entry.detail ?? label)
      : null;
  const showInlineStop = inlineStopRowId === row.id && onInterrupt !== null;

  const button = (
    <button
      type="button"
      className={cn(
        "group/live-work flex w-full max-w-full cursor-pointer rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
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
        label={
          thoughtIsStatus ? (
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
          ) : (
            label
          )
        }
        dir={thoughtPreview === null ? undefined : thoughtPreviewDirection(thoughtPreview)}
        iconName={workEntryIconName(row.entry)}
        toolIcon={row.entry.toolIcon ?? row.entry.toolSource?.icon ?? serverIcon}
        failed={failed}
        active={row.active}
      />
    </button>
  );

  if (!showInlineStop) return button;
  return (
    <div className="flex min-w-0 items-center justify-between gap-2 pb-9">
      <div className="min-w-0 flex-1">{button}</div>
      <TimelineStopGenerationButton
        disabled={!ctx.canOperateThread}
        pending={stopPending}
        shortcutLabel={stopShortcutLabel}
        onInterrupt={onInterrupt}
      />
    </div>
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
    <WorkGroupHeader
      label={row.summary}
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

function WorkGroupHeader(props: {
  label: string;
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
      aria-expanded={props.expanded}
      onClick={props.onToggle}
      icon={
        <ToolActivityIconView
          icon={props.toolIcon}
          fallbackName={props.iconName}
          className="size-4 shrink-0 stroke-2 text-icon-muted"
          muted
        />
      }
      label={<span className="block truncate">{props.label}</span>}
      trailing={
        <TimelineRowTimestamp createdAt={props.createdAt} timestampFormat={props.timestampFormat} />
      }
    />
  );
}
