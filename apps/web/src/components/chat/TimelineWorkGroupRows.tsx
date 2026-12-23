import { T, useGT, useMessages, plural, part, select } from "gt-react";
import { sliceThoughtPreviewSource, thoughtPreviewMarkdown } from "./TimelineWorkEntryRow.logic";
import {
  TimelineApprovalCtx,
  type TimelinePendingRequest,
  type TimelineRow,
  TimelineRowActivityCtx,
  TimelineRowCtx,
  type TimelineWorkEntry,
  WorkGroupViewCtx,
  type WorkGroupViewedImage,
} from "./timelineRowContext";
import { V2SubagentGroup } from "./TimelineV2EventRow";
import {
  ApprovalWorkEntryRow,
  ReasoningTraceContent,
  SimpleWorkEntryRow,
  ThreadReadLabel,
  threadReadLabel,
  useThreadReadTarget,
  ViewedImagesStrip,
} from "./TimelineWorkEntryRow";
import {
  ActivityShimmerOverlay,
  MESSAGE_HEADING_LEVEL,
  SlashCommandChip,
  WORKING_BAR_CLASS_NAME,
  WorkFoldCaret,
  WorkFoldToggle,
  WorkingBarChip,
  WorkingBarControl,
  useCarriedTextFade,
} from "./TimelineRowParts";
import {
  ToolActivityIconView,
  type WorkEntryIconName,
  failedToolIconClassName,
  toolIconAcceptsTint,
} from "./TimelineToolActivityIcon";
import { toolGroupSummaryIconName, workEntryIconName } from "./TimelineWorkEntryRow.logic";
import { formatWorkingTimer, formatWorkingTimerNow } from "./TimelineWorkGroupRows.logic";
import { WorkLogButton, WorkLogList, WorkLogRow, WorkLogTarget, WorkLogVerb } from "./WorkLog";
import { type ToolActivityIcon, type OrchestrationV2TurnItem } from "@t3tools/contracts";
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
import {
  memo,
  use,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { workEntryDisplayIndicatesToolFailure } from "../../session-logic";
import ChatMarkdown from "../ChatMarkdown";
import { escapeAsterisksOutsideMath } from "~/markdown/wordsHast";
import { assetMediaActionsSource } from "./ChatMarkdownMedia";
import {
  Minimize2Icon,
  XIcon,
  LaptopIcon,
  BellIcon,
  ActivityIcon,
  TerminalIcon,
  UsersIcon,
  CircleAlertIcon,
  CircleXIcon,
  MessageCircleQuestionMarkIcon,
  RefreshCwIcon,
  ShieldQuestionMarkIcon,
  ArrowDownIcon,
  CalendarClockIcon,
} from "lucide-react";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { getVirtualizedScrollFadeClassName, ScrollArea } from "../ui/scroll-area";
import {
  liveWorkEntryLabel,
  resolveWorkGroupScrollIndex,
  shouldFollowWorkGroupAppend,
  workEntryIsVisibleInGroup,
  type MessagesTimelineRow,
  type TimelineSlashCommand,
  type WorkingWindow,
  type WorkingWindowItem,
} from "./MessagesTimeline.logic";
import { WorktreeSetupRows } from "./WorktreeSetupCard";
import { RunningFor } from "./RunningFor";
import { worktreeSetupAgentStarted } from "@t3tools/client-runtime/worktree-setup";
import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { markdownPlainText } from "./timelineMinimapItems";
import { formatWorkspaceRelativePath } from "../../filePathDisplay";
import {
  SkillChipPopover,
  skillInstructionsOpener,
  skillPopoverDescription,
} from "./SkillInlineText";
import { shouldPreserveAssistantLineBreaks } from "@t3tools/shared/assistantInsights";
import { useAssistantMessageText } from "../../state/entities";
import { AssistantCitationSource } from "./AssistantCitationSource";
import { presentSlashCommand } from "./timelineSlashCommands";
import { commandRunsTests } from "@t3tools/shared/toolOutput";
import { DiffStatBlocks } from "./DiffStatLabel";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import { ProviderStartingIcon } from "./ProviderStartingIcon";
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
  const singleItem = groupedEntries.length === 1 ? groupedEntries[0]?.projectedItem?.item : null;
  if (singleItem?.type === "approval_request") {
    return <ApprovalWorkEntryRow item={singleItem} />;
  }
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

function WorkingTimer({ createdAt, clock = false }: { createdAt: string; clock?: boolean }) {
  const { activeThreadEnvironmentId } = use(TimelineRowCtx);
  return (
    <span
      ref={tickTextContent(
        () => formatWorkingTimerNow(createdAt, activeThreadEnvironmentId, clock),
        true,
      )}
      className="tabular-nums"
    />
  );
}

const compactWorkEntryHeight = 24;
const expandedWorkEntryHeight = 28;
const workGroupOverflowAllowance = 2 * expandedWorkEntryHeight;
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
        (state.sizes.get(entryId) ?? expandedWorkEntryHeight) - expandedWorkEntryHeight,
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
          estimatedItemSize={expandedWorkEntryHeight}
          drawDistance={240}
          recycleItems
          {...(initialScrollIndex ? { initialScrollIndex } : {})}
          maintainScrollAtEnd={
            appendState.follow ? { animated: false, on: { dataChange: true } } : false
          }
          maintainScrollAtEndThreshold={1 / Math.max(1, fades.viewportHeight)}
          // Measure the restored row even when an intra-row offset puts its
          // estimated bounds outside the list's small bootstrap render window.
          {...(restoringPosition && initialScrollIndex
            ? { alwaysRender: { indices: [initialScrollIndex.index] } }
            : {})}
          maintainVisibleContentPosition
          onLoad={handleLoad}
          onScroll={handleScroll}
          onLayout={updateScrollFades}
          onItemSizeChanged={updateExpandedContentHeight}
          tabIndex={0}
          role="region"
          aria-label={gt`Tool calls`}
          data-tool-group-scroll
          style={{
            maxHeight: `calc(min(18rem, 50dvh) + ${expandedContentHeight}px + var(${workGroupOverflowAllowanceVar}, 0px))`,
          }}
          className={cn(
            "scrollbar-gutter-stable scroll-py-6 -me-(--chat-lane-reach) overflow-x-hidden rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
            getVirtualizedScrollFadeClassName(fades),
          )}
        />
      </WorkLogList>
    </WorkGroupViewCtx>
  );
}

const workEntryKey = (entry: TimelineWorkEntry) => entry.id;

export function WorkingTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "working" }> }) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const {
    isCompacting,
    isPreparingWorktree,
    worktreeSetup,
    pendingRequest,
    providerStartingLabel,
    providerStarting,
  } = use(TimelineRowActivityCtx);
  const window = row.window;
  const [fit, onOverflowChange] = useReducer(
    (current: { overflows: boolean; fade: boolean }, overflows: boolean) =>
      current.overflows === overflows ? current : { overflows, fade: current.fade || !overflows },
    { overflows: false, fade: false },
  );
  // A turn that prepares a worktree keeps one "Working for" line from send to the agent's answer.
  const setupTurn = isPreparingWorktree || worktreeSetup !== null;
  if (
    window?.compactCommand &&
    window.items.length === 0 &&
    window.warnings.length === 0 &&
    !window.stopping &&
    !pendingRequest &&
    !setupTurn
  )
    return null;
  const compacting =
    row.compacting !== undefined || isCompacting || workingWindowHasActiveCompaction(window);
  const label = window?.stopping ? (
    <T>Stopping…</T>
  ) : pendingRequest && row.createdAt ? (
    // The clock stops while the turn waits on the user.
    gt`Paused at ${{ time: formatWorkingTimer(row.createdAt, pendingRequest.createdAt) ?? "0s" }}`
  ) : compacting ? (
    <span className="inline-flex items-center gap-2">
      <Minimize2Icon aria-hidden="true" className="size-3" />
      {row.createdAt ? (
        <T>
          Compacting for <WorkingTimer createdAt={row.createdAt} />
        </T>
      ) : (
        <T>Compacting…</T>
      )}
    </span>
  ) : providerStartingLabel && !setupTurn ? (
    // Until the provider opens a turn, the run is still launching it.
    providerStarting ? (
      <span className="inline-flex items-center gap-1.5">
        <ProviderStartingIcon
          environmentId={ctx.activeThreadEnvironmentId}
          instanceId={providerStarting.instanceId}
          driver={providerStarting.driver}
        />
        <span>{providerStartingLabel}</span>
      </span>
    ) : (
      providerStartingLabel
    )
  ) : row.createdAt ? (
    <T>
      Working for <WorkingTimer createdAt={row.createdAt} />
    </T>
  ) : (
    <T>Working...</T>
  );
  const historyOpen = window?.historyOpen ?? false;
  const foldable =
    window !== undefined && (historyOpen || (fit.overflows && window.items.length > 0));
  const setupLive = worktreeSetup?.phase === "running" && !worktreeSetupAgentStarted(worktreeSetup);
  const terminalId = worktreeSetup?.setupScript?.terminalId ?? null;
  const openTerminal = ctx.onOpenWorktreeSetupTerminal;
  const setupRows = worktreeSetup ? (
    <WorktreeSetupRows
      environmentId={ctx.activeThreadEnvironmentId}
      snapshot={worktreeSetup}
      startingLabel={providerStartingLabel}
      onOpenTerminal={openTerminal && terminalId ? () => openTerminal(terminalId) : null}
    />
  ) : null;
  return (
    <div>
      <div className={WORKING_BAR_CLASS_NAME}>
        <WorkFoldToggle
          togglable={foldable}
          expanded={historyOpen}
          fadeCaret={fit.fade}
          aria-label={
            foldable ? (historyOpen ? gt`Close work history` : gt`Open work history`) : undefined
          }
          onClick={() => {
            if (window) ctx.onToggleWorkingHistory(window.key);
          }}
        >
          <span className="relative shrink-0 overflow-hidden whitespace-nowrap">{label}</span>
        </WorkFoldToggle>
        {/* One trailing group: two auto margins would split the free space and center the chip. */}
        <div className="ms-auto flex min-w-0 items-center justify-end gap-2">
          {setupLive && ctx.onWorktreeSetupWorkLocally ? (
            <WorkingBarChip
              icon={<LaptopIcon aria-hidden className="size-3 shrink-0" />}
              onClick={ctx.onWorktreeSetupWorkLocally}
            >
              <T>Work locally</T>
            </WorkingBarChip>
          ) : null}
          {setupLive && ctx.onCancelWorktreeSetup ? (
            <Button size="xs" variant="ghost-muted" onClick={ctx.onCancelWorktreeSetup}>
              <XIcon aria-hidden className="size-3" />
              <T>Cancel</T>
            </Button>
          ) : null}
          {window ? (
            <WorkingBarSlot
              window={window}
              pendingRequest={pendingRequest}
              setupFailed={
                worktreeSetup?.stages.some((stage) => stage.status === "failed") ?? false
              }
            />
          ) : null}
        </div>
      </div>
      {window ? (
        <WorkingWindowView
          window={window}
          itemKey={row.id}
          leading={setupRows}
          onOverflowChange={onOverflowChange}
        />
      ) : setupRows ? (
        <div className="flex min-w-0 flex-col gap-1 pt-2">{setupRows}</div>
      ) : null}
      {window && window.viewedImages.length > 0 ? (
        <div className="pt-2">
          <ViewedImagesStrip images={window.viewedImages} />
        </div>
      ) : null}
    </div>
  );
}

export function ThinkingTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "thinking" }> }) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const {
    isCompacting,
    isPreparingWorktree,
    liveAnswerPreview,
    providerStartingLabel,
    providerStarting,
  } = use(TimelineRowActivityCtx);
  const approvalCtx = use(TimelineApprovalCtx);
  if (isPreparingWorktree || isCompacting) return <WorkLogRow label="" />;
  // A failed group keeps this disclosure while an approval waits, but nothing is thinking then.
  const live = approvalCtx.pendingApprovals.size === 0;
  const { groupId } = row;
  const activity = (
    <LiveActivityRow
      label={providerStartingLabel ?? row.label ?? liveAnswerPreview ?? gt`Thinking`}
      iconName="brain"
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
    />
  );
  if (groupId === undefined) return activity;
  return (
    <LiveWorkToggle
      aria-expanded={row.expanded === true}
      onClick={() => ctx.onToggleWorkGroup(groupId, row.id)}
    >
      {activity}
    </LiveWorkToggle>
  );
}

/** A live activity row that is its work group's disclosure: the whole row toggles it. */
function LiveWorkToggle({
  stacked = false,
  ...props
}: Omit<ComponentProps<"button">, "type" | "className"> & {
  /** Stacks a thought line above the status row. */
  stacked?: boolean;
}) {
  return (
    <div className="flex w-full min-w-0 items-end gap-2.5">
      <button
        type="button"
        className={cn(
          "group/live-work flex min-w-0 flex-1 cursor-pointer rounded-md text-left hover:surface-ghost-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          stacked ? "flex-col items-start" : "min-h-6 items-center",
        )}
        {...props}
      />
    </div>
  );
}

function LiveActivityRow({
  label,
  iconName,
  iconNode,
  toolIcon,
  failed = false,
  active = false,
}: {
  label: ReactNode;
  iconName?: WorkEntryIconName;
  /** Replaces the named icon. */
  iconNode?: ReactNode;
  toolIcon?: ToolActivityIcon | undefined;
  failed?: boolean;
  active?: boolean;
}) {
  const { isWorking, pendingRequest, turnEnded } = use(TimelineRowActivityCtx);
  const animated = isWorking && active && !failed && !pendingRequest && !turnEnded;
  return (
    <div
      ref={animated ? observeVisibleAnimation : undefined}
      className="relative min-h-6 w-full min-w-0 overflow-hidden rounded-md"
    >
      <LiveActivityContent
        label={label}
        iconName={iconName}
        iconNode={iconNode}
        toolIcon={toolIcon}
        failed={failed}
        announceFailure={failed}
      />
      {animated ? (
        <ActivityShimmerOverlay>
          <LiveActivityContent
            label={label}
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
  iconName,
  iconNode,
  toolIcon,
  failed = false,
  announceFailure = false,
  highlighted = false,
}: {
  label: ReactNode;
  iconName: WorkEntryIconName | undefined;
  iconNode?: ReactNode;
  toolIcon?: ToolActivityIcon | undefined;
  failed?: boolean;
  announceFailure?: boolean;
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
              "flex size-3.5 items-center justify-center",
              failed
                ? failedToolIconClassName
                : highlighted
                  ? "text-foreground"
                  : "text-dim-foreground",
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
                className="block size-3.5 shrink-0 stroke-2"
                muted={!highlighted}
              />
            )}
          </span>
        ) : null
      }
      label={
        <span className={cn("block truncate", highlighted && "text-foreground")}>{label}</span>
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
  const threadTarget = useThreadReadTarget(
    row.entry,
    ctx.activeThreadEnvironmentId,
    ctx.threadRef !== null,
  );
  const label = liveWorkEntryLabel(row.entry, ctx.workspaceRoot, row.active, m, ctx.windowsHost);
  const threadLabel = threadReadLabel(label, row.entry, threadTarget, m);

  const item = row.entry.projectedItem?.item;
  if (item?.type === "approval_request") return <ApprovalWorkEntryRow item={item} />;

  const failed = workEntryDisplayIndicatesToolFailure(row.entry);
  const thoughtLine =
    row.thought && !row.expanded
      ? liveThoughtLine(sliceThoughtPreviewSource(row.thought.detail ?? ""))
      : "";
  const thoughtIsStatus = thoughtLine !== "" && row.entry === row.thought;

  return (
    <LiveWorkToggle
      stacked={thoughtLine !== ""}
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
            <span className="flex size-4 items-center justify-center text-dim-foreground">
              <ToolActivityIconView
                icon={undefined}
                fallbackName="brain"
                className="block size-4 shrink-0 stroke-2"
                muted
              />
            </span>
          }
          label={
            <span className="line-clamp-4">
              <ChatMarkdown
                inline
                text={escapeAsterisksOutsideMath(thoughtLine)}
                cwd={ctx.markdownCwd}
                parseRawHtml={false}
                extensions={thoughtPreviewMarkdown(gt`Thought`)}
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
          ) : row.entry.itemType === "reasoning" ? (
            <ChatMarkdown
              inline
              text={sliceThoughtPreviewSource(row.entry.detail ?? label)}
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
        iconName={workEntryIconName(row.entry)}
        toolIcon={row.entry.toolIcon ?? row.entry.toolSource?.icon ?? serverIcon}
        failed={failed}
        active={row.active}
      />
    </LiveWorkToggle>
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
  onToggle: () => void;
}) {
  const gt = useGT();
  return (
    <div className="pb-2">
      <WorkLogButton
        aria-label={props.failed ? gt`${{ label: props.label }}, tool call failed` : props.label}
        aria-expanded={props.expanded}
        onClick={props.onToggle}
        icon={
          <ToolActivityIconView
            icon={props.toolIcon}
            fallbackName={props.iconName}
            className={cn(
              "size-3.5 shrink-0 stroke-2",
              props.failed ? "text-muted-foreground" : "text-dim-foreground",
            )}
            muted
          />
        }
        label={<span className="block truncate text-secondary-label">{props.label}</span>}
      />
    </div>
  );
}

export function BackgroundActivityTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "background-activity" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const label = row.active
    ? gt`${plural(
        { count: row.updateCount },
        {
          one: part`${{ count: row.updateCount }} wake-up…`,
          other: part`${{ count: row.updateCount }} wake-ups…`,
        },
      )}`
    : gt`${plural(
        { count: row.updateCount },
        {
          one: part`${{ count: row.updateCount }} wake-up`,
          other: part`${{ count: row.updateCount }} wake-ups`,
        },
      )}`;
  const tasksQuery = useEnvironmentQuery(
    row.automations.length > 0
      ? serverEnvironment.scheduledTasksLive({
          environmentId: ctx.activeThreadEnvironmentId,
          input: {},
        })
      : null,
  );
  const taskTitles = [...new Set(row.automations)].map(
    (taskId) => tasksQuery.data?.tasks.find((task) => task.id === taskId)?.title ?? gt`Automation`,
  );
  // Once something follows the fold, its first answer line says what the wake-ups came to.
  const answer = row.foldedAnswer ? markdownPlainText(row.foldedAnswer) : "";
  const tasks = taskTitles.join(", ");
  const summary = answer
    ? [answer, ...taskTitles].join(", ")
    : [...row.updates.map((update) => update.summary), ...taskTitles].join(", ");
  const sources = new Map<string, number>();
  for (const update of row.updates) {
    sources.set(update.source.kind, (sources.get(update.source.kind) ?? 0) + 1);
  }
  // The inline calendar before the task names already marks scheduled runs.
  const inlineTasks = !row.expanded && answer !== "" && tasks !== "";
  if (row.automations.length > 0 && !inlineTasks) {
    sources.set("automation", row.automations.length);
  }
  return (
    <WorkLogButton
      aria-label={gt`${{ label }}: ${{ summary }}`}
      aria-expanded={row.expanded}
      onClick={() => ctx.onToggleWorkGroup(row.id, row.id)}
      icon={<BellIcon aria-hidden className="size-3.5 text-dim-foreground" />}
      label={
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="shrink-0 text-label">{label}</span>
          {/* Open, the rows below say it; the bare count is what reads as unfolded. */}
          {row.expanded ? null : answer ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span className="flex min-w-0 flex-1 items-center gap-1.5 text-body text-dim-foreground" />
                }
              >
                <span className="min-w-0 truncate">{answer}</span>
                {/* The task names give way first, then the answer; the calendar always stays.
                    Names with under 12ch of room wrap to the clipped second line. */}
                {tasks ? (
                  <span className="flex h-lh min-w-3 grow basis-0 flex-wrap gap-x-1 overflow-hidden">
                    <span className="flex h-lh shrink-0 items-center">
                      <CalendarClockIcon aria-hidden className="size-3" />
                    </span>
                    <span className="min-w-0 grow basis-[12ch] truncate">{tasks}</span>
                  </span>
                ) : null}
              </TooltipTrigger>
              <TooltipPopup>
                {answer}
                {tasks ? <span className="block">{tasks}</span> : null}
              </TooltipPopup>
            </Tooltip>
          ) : (
            <span className="min-w-0 flex-1 truncate text-body text-dim-foreground">{summary}</span>
          )}
        </span>
      }
      trailing={
        <span className="flex shrink-0 items-center gap-2">
          <span className="flex items-center gap-0.75">
            {[...sources].map(([kind, count]) => {
              const Icon =
                kind === "monitor"
                  ? ActivityIcon
                  : kind === "command"
                    ? TerminalIcon
                    : kind === "subagent" || kind === "delegated_task"
                      ? UsersIcon
                      : kind === "automation"
                        ? CalendarClockIcon
                        : BellIcon;
              return (
                <span
                  key={kind}
                  aria-label={
                    kind === "automation"
                      ? gt`${plural(
                          { count },
                          {
                            one: part`${{ count }} automation run`,
                            other: part`${{ count }} automation runs`,
                          },
                        )}`
                      : gt`${select(
                          { kind },
                          {
                            monitor: part`${{ count }} monitor`,
                            command: part`${{ count }} command`,
                            subagent: part`${{ count }} subagent`,
                            delegated_task: part`${{ count }} delegated task`,
                            other: part`${{ count }} ${{ kind }}`,
                          },
                        )}`
                  }
                  className="inline-flex shrink-0 items-center gap-1 text-dim-foreground"
                >
                  <Icon aria-hidden className="size-3" />
                </span>
              );
            })}
          </span>
          <WorkFoldCaret expanded={row.expanded} />
        </span>
      }
    />
  );
}

/** A request waiting on the user, in the tone of its slot: approvals warn, questions inform. */
function WorkingRequestRow({ entry }: { entry: TimelineWorkEntry }) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const approval = entry.itemType === "approval_request";
  const target = approval
    ? (entry.command ?? entry.detail ?? null)
    : gt({ context: "follows Waiting, a question awaits the user" })`for your answer`;
  return (
    <WorkLogRow
      icon={
        approval ? (
          <ShieldQuestionMarkIcon aria-hidden className="size-3.5 text-warning-foreground" />
        ) : (
          <MessageCircleQuestionMarkIcon aria-hidden className="size-3.5 text-info-foreground" />
        )
      }
      label={
        <span className="flex min-w-0 items-baseline gap-1.5">
          <span
            className={cn(
              "shrink-0 text-label",
              approval ? "text-warning-foreground" : "text-info-foreground",
            )}
          >
            {approval
              ? entry.command
                ? gt({ context: "a command name follows" })`Wants to run`
                : gt`Needs approval`
              : gt({ context: "for your answer follows" })`Waiting`}
          </span>
          {target ? (
            <span className="min-w-0 truncate text-dim-foreground">
              {approval && entry.command
                ? formatWorkspaceRelativePath(entry.command, ctx.workspaceRoot)
                : target}
            </span>
          ) : null}
        </span>
      }
    />
  );
}

function WorkingWindowText({
  item,
  itemKey,
}: {
  item: Extract<WorkingWindowItem, { kind: "text" }>;
  itemKey: string;
}) {
  const ctx = use(TimelineRowCtx);
  const liveText = useAssistantMessageText(
    item.message.streaming ? ctx.threadRef : null,
    item.projectedItemId,
  );
  const text = liveText ?? item.message.text;
  const textRef = useCarriedTextFade(item.message.id, Boolean(item.message.streaming));
  if (text.trim().length === 0) return null;
  return (
    <div ref={textRef} className="min-w-0 px-1 py-2">
      <AssistantCitationSource
        messageId={item.message.id}
        {...(ctx.threadRef ? { threadRef: ctx.threadRef } : {})}
        itemKey={itemKey}
        request={ctx.citationRequest}
        listRef={ctx.listRef}
      >
        <ChatMarkdown
          text={text}
          cwd={ctx.markdownCwd}
          threadRef={ctx.threadRef ?? undefined}
          isStreaming={Boolean(item.message.streaming)}
          lineBreaks={shouldPreserveAssistantLineBreaks(text)}
          skills={ctx.skills}
          headingLevelOffset={MESSAGE_HEADING_LEVEL}
          onUseArtifactTemplate={ctx.onUseArtifactTemplate}
          onRunShellCommand={ctx.onRunShellCommand}
          onImageExpand={ctx.onImageExpand}
        />
      </AssistantCitationSource>
    </div>
  );
}

const WorkingWindowItemView = memo(function WorkingWindowItemView({
  item,
  itemKey,
  current,
}: {
  item: WorkingWindowItem;
  itemKey: string;
  current: boolean;
}) {
  const ctx = use(TimelineRowCtx);
  if (item.kind === "text") {
    return <WorkingWindowText item={item} itemKey={itemKey} />;
  }
  if (item.kind === "agents") {
    return <V2SubagentGroup row={item.row} />;
  }
  const { entry } = item;
  if (entry.toolLifecycleStatus === "inProgress") {
    if (entry.itemType === "approval_request" || entry.itemType === "user_input_request") {
      return <WorkingRequestRow entry={entry} />;
    }
    const label = liveWorkEntryLabel(entry, ctx.workspaceRoot, true);
    return (
      <LiveActivityRow
        label={
          entry.itemType === "command_execution" && entry.command?.trim() ? (
            <>
              {label}
              <RunningFor
                startedAt={entry.createdAt}
                environmentId={ctx.activeThreadEnvironmentId}
              />
            </>
          ) : (
            label
          )
        }
        iconName={workEntryIconName(entry)}
        toolIcon={entry.toolIcon ?? entry.toolSource?.icon}
        active={current}
      />
    );
  }
  const failedTestRun =
    entry.itemType === "command_execution" &&
    workEntryDisplayIndicatesToolFailure(entry) &&
    commandRunsTests(entry.command ?? entry.label);
  return (
    <SimpleWorkEntryRow
      workEntry={entry}
      workspaceRoot={ctx.workspaceRoot}
      severeFailure={failedTestRun}
    />
  );
});

function WorkingWindowView({
  window,
  itemKey,
  leading,
  onOverflowChange,
}: {
  window: WorkingWindow;
  itemKey: string;
  /** Rows the turn shows before its first item, such as its worktree setup. */
  leading: ReactNode;
  onOverflowChange: (overflows: boolean) => void;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const {
    isCompacting,
    isPreparingWorktree,
    turnEnded,
    pendingRequest,
    liveAnswerPreview,
    providerStartingLabel,
  } = use(TimelineRowActivityCtx);
  const open = window.historyOpen;
  const [history, setHistory] = useState<{ head: number; tailStart: number } | null>(null);
  if (open && history === null) {
    setHistory({
      head: WORKING_HISTORY_BATCH,
      tailStart: Math.max(0, window.items.length - WORKING_WINDOW_TAIL),
    });
  }
  const windowRef = useRef<HTMLDivElement>(null);
  const spacerRef = useRef<HTMLDivElement>(null);
  const [collapseClips, setCollapseClips] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the expanded height before the collapse transition paints its first frame
  useLayoutEffect(() => {
    if (open) return;
    setCollapseClips((windowRef.current?.scrollHeight ?? 0) > WORKING_WINDOW_COLLAPSED_HEIGHT);
  }, [open]);
  const { onWorkingHistoryMoving, onWorkingHistorySettled } = ctx;
  const hasHistory = history !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the timeline holds off following its end, and older items stay mounted, until the open or collapse transition finishes
  useEffect(() => {
    if (!open && !hasHistory) return;
    onWorkingHistoryMoving(true);
    let cancelled = false;
    void transitionsSettled(windowRef.current).then(() => {
      if (cancelled) return;
      onWorkingHistoryMoving(false);
      onWorkingHistorySettled();
      if (!open) setHistory(null);
    });
    return () => {
      cancelled = true;
      onWorkingHistoryMoving(false);
    };
  }, [open, hasHistory, onWorkingHistoryMoving, onWorkingHistorySettled]);
  const head = history?.head;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts older items as the timeline scroll brings them near the viewport
  useEffect(() => {
    const spacer = spacerRef.current;
    if (!open || head === undefined || !spacer) return;
    let observer: IntersectionObserver | undefined;
    let cancelled = false;
    void transitionsSettled(windowRef.current).then(() => {
      if (cancelled) return;
      observer = new IntersectionObserver(
        (entries) => {
          if (!entries.some((entry) => entry.isIntersecting)) return;
          setHistory(
            (current) => current && { ...current, head: current.head + WORKING_HISTORY_BATCH },
          );
        },
        { scrollMargin: "100% 0px" },
      );
      observer.observe(spacer);
    });
    return () => {
      cancelled = true;
      observer?.disconnect();
    };
  }, [open, head]);
  const { workGroupViewState, onToggleWorkEntry } = ctx;
  const viewedImages = useWorkGroupViewedImages(
    window.items.flatMap((item) => (item.kind === "work" ? [item.entry] : [])),
  );
  // Entries opened in the history keep their state, and toggling one keeps the bar in place.
  const groupView = (() => ({
    state: workGroupViewState,
    viewedImages,
    onToggleEntry: () => onToggleWorkEntry("working-indicator-row"),
  }))();
  const headEnd = history ? Math.min(history.head, history.tailStart) : 0;
  const unmounted = history ? history.tailStart - headEnd : 0;
  const shown = history
    ? window.items.slice(history.tailStart)
    : window.items.slice(-WORKING_WINDOW_TAIL);
  const renderItem = (item: WorkingWindowItem) => (
    <div key={item.id} className="min-w-0">
      <WorkingWindowItemView item={item} itemKey={itemKey} current={item === window.items.at(-1)} />
    </div>
  );
  const showThinking =
    !turnEnded &&
    !pendingRequest &&
    providerStartingLabel === null &&
    !window.answering &&
    !workingWindowItemIsLive(window.items.at(-1)) &&
    !isCompacting &&
    !isPreparingWorktree &&
    !workingWindowHasActiveCompaction(window);
  if (shown.length === 0 && !showThinking && !leading) return null;
  return (
    <WorkGroupViewCtx value={groupView}>
      <div
        ref={windowRef}
        role="region"
        aria-label={gt`Work history`}
        className={cn(
          // The gap under the bar sits inside the window, so its fade reaches the hairline.
          // The collapsed window keeps the gap inside its own scroller instead.
          "flex min-w-0 flex-col justify-end gap-1 overflow-clip transition-[height] duration-200 ease-out motion-reduce:transition-none",
          history !== null && "pt-2",
          open
            ? "[height:calc-size(auto,size)]"
            : "[height:calc-size(auto,min(size,220px))] not-supports-[height:calc-size(auto,size)]:max-h-[220px]",
          !open && history !== null && collapseClips && "working-window-collapse-fade",
        )}
      >
        {history === null ? (
          <CollapsedWorkingWindow
            key={window.key}
            items={window.items}
            itemKey={itemKey}
            leading={leading}
            showThinking={showThinking}
            onOverflowChange={onOverflowChange}
          />
        ) : (
          <>
            {leading}
            {history ? window.items.slice(0, headEnd).map(renderItem) : null}
            {unmounted > 0 ? (
              <div
                ref={spacerRef}
                aria-hidden
                className="shrink-0"
                style={{ height: unmounted * (compactWorkEntryHeight + 4) }}
              />
            ) : null}
            {shown.map(renderItem)}
            {showThinking ? (
              <LiveActivityRow label={liveAnswerPreview ?? gt`Thinking`} iconName="brain" active />
            ) : null}
          </>
        )}
      </div>
    </WorkGroupViewCtx>
  );
}

function CollapsedWorkingWindow({
  items,
  itemKey,
  leading,
  showThinking,
  onOverflowChange,
}: {
  items: WorkingWindow["items"];
  itemKey: string;
  leading: ReactNode;
  showThinking: boolean;
  onOverflowChange: (overflows: boolean) => void;
}) {
  const gt = useGT();
  const rootRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const spacerRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const prependRef = useRef<{ height: number; top: number; inSpacer: boolean } | null>(null);
  const [following, setFollowing] = useState(true);
  const [start, setStart] = useState(() => Math.max(0, items.length - WORKING_WINDOW_TAIL));
  const getViewport = () =>
    rootRef.current?.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');
  // Following runs in ResizeObserver after layout; only a prepend needs correction before paint.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- preserves the visible offset when mounting an older batch
  useLayoutEffect(() => {
    const prepend = prependRef.current;
    if (!prepend) return;
    const viewport = getViewport();
    if (!viewport) return;
    viewport.scrollTop =
      prepend.top + (prepend.inSpacer ? 0 : viewport.scrollHeight - prepend.height);
    prependRef.current = null;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- content can grow between renders while markdown and command output stream
  useLayoutEffect(() => {
    const viewport = rootRef.current?.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]',
    );
    const content = contentRef.current;
    if (!viewport || !content) return;
    viewport.scrollTop = viewport.scrollHeight;
    const reportOverflow = () =>
      onOverflowChange(viewport.scrollHeight - viewport.clientHeight > 1);
    reportOverflow();
    return observeResize([content, viewport], () => {
      reportOverflow();
      if (followRef.current) {
        viewport.scrollTop = viewport.scrollHeight;
      } else if (scrolledToEnd(viewport)) {
        followRef.current = true;
        setFollowing(true);
      }
    });
  }, [onOverflowChange]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts older items as scrolling brings the spacer near the viewport
  useEffect(() => {
    const viewport = rootRef.current?.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]',
    );
    const spacer = spacerRef.current;
    if (start === 0 || !viewport || !spacer) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (prependRef.current || !entries.some((entry) => entry.isIntersecting)) return;
        prependRef.current = {
          height: viewport.scrollHeight,
          top: viewport.scrollTop,
          inSpacer:
            viewport.scrollTop === 0 ||
            viewport.scrollTop + viewport.clientHeight <= spacer.offsetHeight,
        };
        setStart((current) => Math.max(0, current - WORKING_HISTORY_BATCH));
      },
      { root: viewport, rootMargin: "80px 0px" },
    );
    observer.observe(spacer);
    return () => observer.disconnect();
  }, [start]);

  return (
    <div className="working-window-scroll-fade relative min-h-0 min-w-0 shrink-0">
      <ScrollArea
        ref={rootRef}
        className="h-auto max-h-[220px]"
        scrollFade
        scrollFadePadding={false}
        chainVerticalScroll
        viewportTabIndex={0}
        onScrollCapture={(event) => {
          const viewport = getViewport();
          if (!viewport || event.target !== viewport || prependRef.current) return;
          const atEnd = scrolledToEnd(viewport);
          followRef.current = atEnd;
          setFollowing(atEnd);
          if (atEnd) setStart(Math.max(start, items.length - WORKING_WINDOW_TAIL));
        }}
      >
        <div ref={contentRef} className="flex min-w-0 flex-col gap-1 pt-2">
          {leading}
          {start > 0 ? (
            <div
              ref={spacerRef}
              aria-hidden
              className="shrink-0"
              style={{ height: start * (compactWorkEntryHeight + 4) }}
            />
          ) : null}
          {items.slice(start).map((item) => (
            <div key={item.id} className="min-w-0">
              <WorkingWindowItemView
                item={item}
                itemKey={itemKey}
                current={item === items.at(-1)}
              />
            </div>
          ))}
          {showThinking ? <LiveActivityRow label={gt`Thinking`} iconName="brain" active /> : null}
        </div>
      </ScrollArea>
      {!following ? (
        <div className="pointer-events-none absolute end-2 bottom-1">
          <div className="pointer-events-auto">
            <Button
              size="compact"
              variant="secondary"
              onClick={() => {
                followRef.current = true;
                setFollowing(true);
                const viewport = getViewport();
                if (viewport) viewport.scrollTop = viewport.scrollHeight;
              }}
            >
              <ArrowDownIcon aria-hidden />
              <T>Jump to latest</T>
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function scrolledToEnd(viewport: HTMLElement) {
  return viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= 2;
}

function workingWindowItemIsLive(item: WorkingWindowItem | undefined): boolean {
  if (item === undefined) return false;
  if (item.kind === "work") return item.entry.toolLifecycleStatus === "inProgress";
  if (item.kind === "text") return Boolean(item.message.streaming);
  return (item.row.subagents ?? [item.row.projectedItem]).some(({ item: member }) =>
    subagentItemIsLive(member.status),
  );
}

const WORKING_WINDOW_TAIL = 12;
const WORKING_WINDOW_COLLAPSED_HEIGHT = 220;

const WORKING_HISTORY_BATCH = 50;

const transitionsSettled = (element: HTMLElement | null) =>
  Promise.allSettled(element?.getAnimations().map((animation) => animation.finished) ?? []);

function WorkingBarWarnings({ warnings }: { readonly warnings: WorkingWindow["warnings"] }) {
  const gt = useGT();
  const first = warnings[0];
  if (!first) return null;
  const triggerLabel =
    warnings.length === 1
      ? (first.title ??
        (first.repeatCount !== undefined && first.repeatCount > 1
          ? gt`Warning ×${{ count: first.repeatCount }}`
          : gt`Warning`))
      : gt`${plural(
          { count: warnings.length },
          {
            one: part`${{ count: warnings.length }} warning`,
            other: part`${{ count: warnings.length }} warnings`,
          },
        )}`;
  const ariaLabel =
    warnings.length === 1
      ? gt`Show warning: ${{ label: first.title ?? first.message }}`
      : gt`${plural(
          { count: warnings.length },
          {
            one: part`Show ${{ count: warnings.length }} warning`,
            other: part`Show ${{ count: warnings.length }} warnings`,
          },
        )}`;
  return (
    <Popover>
      <PopoverTrigger
        render={
          <WorkingBarControl
            variant="chip"
            tone="warning"
            aria-label={ariaLabel}
            data-working-bar-warnings={warnings.length}
          />
        }
      >
        <CircleAlertIcon aria-hidden />
        <span className="min-w-0 max-w-44 truncate">{triggerLabel}</span>
      </PopoverTrigger>
      <PopoverPopup
        side="bottom"
        align="end"
        width="md"
        padding="compact"
        aria-label={
          warnings.length === 1
            ? gt({ context: "heading of working warnings popover" })`Warning`
            : gt({ context: "heading of working warnings popover" })`Warnings`
        }
      >
        <div className="flex max-h-60 flex-col divide-y divide-divider overflow-y-auto">
          {warnings.map((warning) => (
            <div key={warning.id} className="flex items-start gap-2 py-2 first:pt-0.5 last:pb-0.5">
              <CircleAlertIcon
                aria-hidden
                className="mt-0.5 size-3.5 shrink-0 text-warning-foreground"
              />
              <div className="min-w-0 flex-1 space-y-0.5">
                {warning.title ? (
                  <p className="text-label text-warning-foreground">{warning.title}</p>
                ) : null}
                <p className="whitespace-pre-wrap break-words text-body text-foreground">
                  {warning.message}
                </p>
              </div>
              {warning.repeatCount !== undefined && warning.repeatCount > 1 ? (
                <span
                  data-work-entry-repeat-count={warning.repeatCount}
                  className="shrink-0 text-caption text-dim-foreground tabular-nums"
                >
                  ×{warning.repeatCount}
                </span>
              ) : null}
            </div>
          ))}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

/**
 * Trailing status on the Working header: non-fatal warnings plus one primary status
 * (needs you, reconnecting, failed tests, setup failed, or diff).
 */
function WorkingBarSlot({
  window,
  pendingRequest,
  setupFailed,
}: {
  window: WorkingWindow;
  pendingRequest: TimelinePendingRequest | null;
  /** The turn's worktree setup failed; its rows scroll out of the window as work arrives. */
  setupFailed: boolean;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const warningsControl =
    window.warnings.length > 0 ? <WorkingBarWarnings warnings={window.warnings} /> : null;
  let statusSlot: ReactNode = null;
  if (pendingRequest) {
    const Icon =
      pendingRequest.kind === "approval" ? ShieldQuestionMarkIcon : MessageCircleQuestionMarkIcon;
    const content = (
      <>
        <Icon aria-hidden className="size-3 shrink-0" />
        <span className="min-w-0 truncate">{pendingRequest.label}</span>
      </>
    );
    // A question's answer goes in the composer editor, so the slot focuses it; an approval
    // lives in the timeline, so clicking scrolls its card into view.
    const focusComposer = pendingRequest.kind === "question" ? ctx.onFocusComposer : null;
    const scrollToApproval =
      pendingRequest.kind === "approval"
        ? () => {
            ctx.listRef.current
              ?.getScrollableNode()
              ?.querySelector<HTMLElement>("[data-approval-request-id]")
              ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
          }
        : null;
    const className = cn(
      "inline-flex h-[22px] min-w-0 shrink items-center gap-1.5 rounded-row text-meta focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
      pendingRequest.kind === "approval"
        ? "bg-warning-foreground/10 px-2 text-warning-foreground"
        : "text-info-foreground",
      (focusComposer || scrollToApproval) && "cursor-pointer",
    );
    statusSlot = (
      <Tooltip>
        <TooltipTrigger
          render={
            focusComposer ? (
              <WorkingBarControl variant="question" onClick={focusComposer} />
            ) : scrollToApproval ? (
              <WorkingBarControl variant="chip" tone="warning" onClick={scrollToApproval} />
            ) : (
              <span className={className} />
            )
          }
        >
          {content}
        </TooltipTrigger>
        <TooltipPopup>
          <span className="block">{pendingRequest.label}</span>
          <span className="block">
            {pendingRequest.kind === "approval" ? (
              <T>Scroll to approval</T>
            ) : (
              <T>Answer in the composer</T>
            )}
          </span>
        </TooltipPopup>
      </Tooltip>
    );
  } else if (window.retryAttempt !== null) {
    statusSlot = (
      <span className="inline-flex shrink-0 items-center gap-1.5 text-meta text-warning-foreground">
        <RefreshCwIcon aria-hidden className="size-3" />
        <span>
          <T>Reconnecting</T>
        </span>
      </span>
    );
  } else if (window.failedTests) {
    const count = window.failedTests.count;
    statusSlot = (
      <span className="inline-flex shrink-0 items-center gap-1.5 text-meta text-error-foreground">
        <CircleXIcon aria-hidden className="size-3" />
        {count === null
          ? gt`Tests failed`
          : gt`${plural(
              { count },
              {
                one: part`${{ count }} test failed`,
                other: part`${{ count }} tests failed`,
              },
            )}`}
      </span>
    );
  } else if (setupFailed) {
    statusSlot = (
      <span className="inline-flex shrink-0 items-center gap-1.5 text-meta text-error-foreground">
        <CircleXIcon aria-hidden className="size-3" />
        <span>
          <T>Setup failed</T>
        </span>
      </span>
    );
  } else if (window.diff) {
    statusSlot = (
      <DiffStatBlocks additions={window.diff.additions} deletions={window.diff.deletions} />
    );
  }
  if (!warningsControl && !statusSlot) return null;
  return (
    <>
      {warningsControl}
      {statusSlot}
    </>
  );
}

function subagentItemIsLive(status: OrchestrationV2TurnItem["status"]): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

function workingWindowHasActiveCompaction(window: WorkingWindow | undefined): boolean {
  return (
    window?.items.some(
      (item) =>
        item.kind === "work" &&
        item.entry.sourceActivityKind === "context-compaction" &&
        item.entry.toolLifecycleStatus === "inProgress",
    ) ?? false
  );
}

/** A command sent on its own: the action's icon, what happened, and the command as a chip. */
export function SlashCommandTimelineRow({
  command,
  actions,
}: {
  command: TimelineSlashCommand;
  actions?: ReactNode;
}) {
  const ctx = use(TimelineRowCtx);
  const { activeTurnStartedAt } = use(TimelineRowActivityCtx);
  const messages = useMessages();
  const {
    icon: Icon,
    verb,
    target,
  } = presentSlashCommand(command, command.state, command.result, messages);
  const skill = command.skill ? ctx.skills.find((entry) => entry.name === command.name) : undefined;
  const compacting = command.name === "compact" && !command.skill && command.state === "running";
  const wrapFailureDetail = command.state === "failed" && target !== null;
  return (
    <WorkLogRow
      wrapLabel={wrapFailureDetail}
      icon={
        <Icon
          aria-hidden="true"
          className={cn(
            "size-3.5",
            command.state === "failed" ? "text-error-foreground" : "text-dim-foreground",
          )}
        />
      }
      label={
        wrapFailureDetail ? (
          <span className="block min-w-0 wrap-break-word">
            <WorkLogVerb tone="error">{verb}</WorkLogVerb>{" "}
            <span className="text-body whitespace-pre-wrap wrap-break-word text-dim-foreground">
              {target}
            </span>
          </span>
        ) : (
          <span className="flex min-w-0 items-center gap-1.5">
            <WorkLogVerb
              tone={
                command.state === "failed"
                  ? "error"
                  : command.state === "done"
                    ? "default"
                    : "muted"
              }
            >
              {compacting && activeTurnStartedAt ? (
                <T>
                  Compacting for <WorkingTimer createdAt={activeTurnStartedAt} />
                </T>
              ) : (
                verb
              )}
            </WorkLogVerb>
            {target ? <WorkLogTarget>{target}</WorkLogTarget> : null}
          </span>
        )
      }
      trailing={
        <span className="relative flex shrink-0 items-center">
          {actions ? (
            <span className="pointer-events-none absolute end-full top-1/2 me-2 flex w-max shrink-0 -translate-y-1/2 group-focus-within/user-row:pointer-events-auto group-hover/user-row:pointer-events-auto pointer-coarse:pointer-events-auto">
              {actions}
            </span>
          ) : null}
          {command.skill ? (
            <SkillChipPopover
              label={formatProviderSkillDisplayName(skill ?? { name: command.name })}
              description={skill ? skillPopoverDescription(skill) : null}
              copyMarkdown={`${command.sigil}${command.name}`}
              onViewInstructions={skillInstructionsOpener(ctx.threadRef, skill)}
            />
          ) : (
            <SlashCommandChip name={command.name} />
          )}
        </span>
      }
    />
  );
}
