import { formatModelSlugName } from "@t3tools/shared/model";
import { useSharedThreadPullRequestBadge } from "~/state/pullRequests";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { asLaunchingThread } from "@t3tools/client-runtime/state/thread-inbox";
import { ThreadHoverCard, ThreadHoverCardTrigger } from "../ThreadHoverCard";
import { JiraAgentThreadIndicator } from "../jiraAgent/JiraAgentIndicator";
import { LinearAgentThreadIndicator } from "../linearAgent/LinearAgentIndicator";
import { ThreadTerminalStatusButton } from "../ThreadStatusIndicators";
import { discardComposerDraft } from "../../lib/discardComposerDraft";
import { formatWorktreePathForDisplay } from "../../worktreeCleanup";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { requestCustomSnooze } from "../customSnoozeDialogStore";
import { useSupportsMultiplePullRequests } from "~/hooks/useSupportsMultiplePullRequests";
import { useDeadlinePassed } from "~/hooks/useDeadline";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import { useDraggable } from "@dnd-kit/core";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  canSnooze,
  hasQueuedTurnStart,
  QUEUED_TURN_START_GRACE_MS,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  resolveSettledThreadTimestamp,
  resolveThreadActivityTimestamp,
} from "@t3tools/client-runtime/state/thread-sort";
import { type EnvironmentThreadSearchMatch } from "@t3tools/client-runtime/state/thread-search";
import {
  formatWorkingDurationLabel,
  resolveThreadProviderStack,
  workingDurationShownMs,
} from "@t3tools/client-runtime/state/models";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { secondTick, toServerClock } from "@t3tools/client-runtime/clock";
import {
  type PipelineStepStatus,
  isPipelineAttentionStatus,
  mergePipelineParentStatus,
  pipelineAttentionNoun,
  pipelineEarlierFoldKey,
  pipelineStepLabelWithoutAttempt,
} from "@t3tools/client-runtime/state/pipeline-nesting";
import {
  AuthOrchestrationOperateScope,
  type ContextMenuSource,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";

import type { TimestampFormat } from "@t3tools/contracts/settings";
import {
  AlarmClockIcon,
  AlarmClockOffIcon,
  ArrowRightLeftIcon,
  BotIcon,
  CheckIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotDashedIcon,
  ClockIcon,
  FolderGit2Icon,
  GitBranchIcon,
  PinIcon,
  PinOffIcon,
  SquarePenIcon,
  TerminalIcon,
  Undo2Icon,
  UnplugIcon,
  XIcon,
} from "lucide-react";
import {
  memo,
  Fragment,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { msg, T, useGT, useMessages, Var, plural, part, n } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

import { useRightPanelStore } from "../../rightPanelStore";
import { useOpenPrLink } from "../../lib/openPullRequestLink";
import { useUiStateStore } from "../../uiStateStore";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { useNowMinute } from "../../hooks/useNowMinute";
import { vcsEnvironment, vcsBranchRevalidation } from "../../state/vcs";
import { useEnvironmentQuery } from "../../state/query";
import { threadEnvironment } from "../../state/threads";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "../../state/session";
import { formatRelativeTime, parseTimestampDate } from "../../timestampFormat";
import type { SidebarThreadSummary } from "../../types";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import {
  AlarmClockFilledIcon,
  CircleAlertFilledIcon,
  CircleCheckFilledIcon,
  CircleHelpFilledIcon,
  ShieldAlertFilledIcon,
  UserAlertFilledIcon,
  UserFilledIcon,
} from "../Icons";
import {
  hasUnseenCompletion,
  shouldRecedeThreadListRow,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import {
  animateSidebarLayoutChanges,
  resolveSidebarRowAccessibility,
  type SidebarDropVerb,
  type SidebarSection,
  resolveSidebarRowStatus,
  type SidebarPipelineProgressSegment,
  resolveThreadLastVisitedAt,
  resolveWorkingStartedAt,
  useRetainedValue,
  withoutRemovedCheckout,
  useSidebarRowSubscriptionLease,
  setFileDragActive,
} from "../Sidebar.logic";
import { resolveLocalCheckoutBranchMismatch } from "../BranchToolbar.logic";
import {
  ThreadLinkedIssueBadgeControl,
  ThreadPullRequestBadgeControl,
  ThreadPullRequestsMiniList,
  ThreadWorktreeIndicator,
  prStatusIndicator,
  terminalStatusFromRunningIds,
  type TerminalStatusIndicator,
  useLinkedThreadPullRequestWithSupport,
  ThreadSearchPullRequestNumber,
} from "../ThreadStatusIndicators";
import { pickSnoozePreset, resolveSnoozePresets, type SnoozePreset } from "../Sidebar.snooze";
import { useThreadShell } from "../../state/entities";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { ThreadSearchMatchExcerpt } from "../ThreadSearchMatch";
import { makeWorkspaceFileDropHandlers } from "../chat/workspaceFileDrop";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import { shouldShowInstanceBadge, type ProviderInstanceEntry } from "../../providerInstances";
import { useThreadRunningTerminalIds } from "../../state/terminalSessions";
import { InlineButton } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { Menu, MenuItem, MenuItemDetail, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  SidebarThreadHostPressureIcon,
  SidebarThreadHostPressureLine,
} from "./SidebarThreadHostPressure";
import { PipelineProgressBar } from "../PipelineProgressBar";
import { MiddleTruncate } from "../ui/middle-truncate";
import {
  resolveSidebarRowLines,
  sidebarRowItemFlexClassName,
  type SidebarRowItemId,
  type SidebarRowLayout,
  type SidebarRowLine,
  type SidebarRowToken,
} from "./sidebarRowLayout";
import { ActivityShimmerOverlay } from "../chat/TimelineRowParts";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { useThreadHasUnsentDraft } from "../../composerDraftStore";
import { useThreadIntentPrefetch } from "./useThreadIntentPrefetch";

// The fields thread rows show. Provider status pushes refresh `checkedAt`,
// status and auth on every provider; leaving those out keeps each
// environment's map, and every memoized row, stable across them.
export type SidebarProviderEntry = Pick<
  ProviderInstanceEntry,
  | "instanceId"
  | "driverKind"
  | "enabled"
  | "displayName"
  | "accentColor"
  | "acpRegistryAgentId"
  | "acpRegistryIconUrl"
  | "models"
>;
function compactSidebarTimeLabel(timestamp: string, nowMs: number, resolve: MessageResolver) {
  const parts = formatRelativeTime(timestamp, nowMs, resolve);
  if (parts === null) return "";
  return parts.suffix === null ? resolve(msg({ context: "relative time" })`now`) : parts.value;
}

function PendingSyncLabel() {
  return (
    <SharedTooltipTrigger
      render={<span />}
      label={
        <>
          <T>Waiting to sync with its environment</T>
        </>
      }
    >
      <T>Pending</T>
    </SharedTooltipTrigger>
  );
}

// Subscribes to the minute tick itself, so only the label re-renders each
// minute. The minute is passed as the clock so it is the formatter's input.
function RelativeTimeLabel(props: { timestamp: string | null }) {
  const nowMinute = useNowMinute();
  const m = useMessages();
  return props.timestamp === null
    ? null
    : compactSidebarTimeLabel(props.timestamp, Date.parse(`${nowMinute}:00.000Z`), m);
}

export function JumpHintBadge(props: { label: string }) {
  return (
    <Kbd aria-hidden data-jump-hint>
      {props.label}
    </Kbd>
  );
}

// The hint stacks over the slot's hidden contents, so the slot keeps their width and the row
// does not shift under the pointer when the hint is narrower (⌘N on macOS).
export const JUMP_HINT_SLOT_CLASS_NAME =
  "grid justify-items-end [&>*]:col-start-1 [&>*]:row-start-1 [&>:not([data-jump-hint])]:invisible";

function WorkingDuration(props: { environmentId: EnvironmentId; startedAt: string | null }) {
  const startedMs = props.startedAt !== null ? Date.parse(props.startedAt) : Number.NaN;
  if (Number.isNaN(startedMs)) return null;
  return <WorkingDurationLabel environmentId={props.environmentId} startedMs={startedMs} />;
}

// Self-ticking on the shared clock, keeping the snapshot stable until the displayed duration changes.
function WorkingDurationLabel(props: { environmentId: EnvironmentId; startedMs: number }) {
  const readShownMs = () =>
    workingDurationShownMs(
      toServerClock(props.environmentId, secondTick.getSnapshot()) - props.startedMs,
    );
  const shownMs = useSyncExternalStore(secondTick.subscribe, readShownMs, readShownMs);
  const messages = useMessages();
  return <span className="tabular-nums">{formatWorkingDurationLabel(shownMs, messages)}</span>;
}

function terminalProcessLabel(count: number, resolve: MessageResolver): string {
  return resolve(
    msg`${plural(
      { count },
      {
        one: part`${{ count }} terminal process running`,
        other: part`${{ count }} terminal processes running`,
      },
    )}`,
  );
}

// The compact provider's instance badge hangs 0.1875rem past the icon's right and bottom edges.
// A clipped line ending in it keeps that much room past its right edge without moving its items.
const LINE_BADGE_ROOM_CLASS_NAME = "-mr-0.75 pr-0.75";
const DIMMED_PROJECT_ICON_CLASS_NAME =
  "opacity-40 grayscale group-focus-within/sidebar-row:opacity-100 group-focus-within/sidebar-row:grayscale-0 group-hover/sidebar-row:opacity-100 group-hover/sidebar-row:grayscale-0";

function SidebarProviderStack(props: {
  thread: SidebarThreadSummary;
  providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
}) {
  const stack = resolveThreadProviderStack(props.thread);
  const currentInstanceId = stack[stack.length - 1]!;
  const currentEntry = props.providerEntryByInstanceId.get(currentInstanceId) ?? null;
  if (currentEntry === null) return null;
  const showInstanceBadge = shouldShowInstanceBadge(
    currentEntry,
    props.providerEntryByInstanceId.values(),
  );
  const current = (
    <ProviderInstanceIcon
      driverKind={currentEntry.driverKind}
      displayName={currentEntry.displayName}
      accentColor={currentEntry.accentColor}
      acpRegistryAgentId={currentEntry.acpRegistryAgentId}
      acpRegistryIconUrl={currentEntry.acpRegistryIconUrl}
      showBadge={showInstanceBadge}
      size="compact"
      iconClassName="opacity-60"
    />
  );
  if (stack.length === 1) {
    return <span className="inline-flex shrink-0 items-center">{current}</span>;
  }
  return (
    <span className="inline-flex shrink-0 items-center">
      {stack.slice(0, -1).map((instanceId) => {
        const entry = props.providerEntryByInstanceId.get(instanceId);
        if (entry === undefined) return null;
        return (
          <ProviderInstanceIcon
            key={instanceId}
            // The next icon overlaps this one. The mask cuts a circle around that icon's whole box
            // out of it, in rem so the cut follows the interface font size.
            className="-mr-1.5 [mask-image:radial-gradient(circle_at_0.78125rem_50%,transparent_0.5625rem,black_0.59375rem)]"
            driverKind={entry.driverKind}
            displayName={entry.displayName}
            acpRegistryAgentId={entry.acpRegistryAgentId}
            acpRegistryIconUrl={entry.acpRegistryIconUrl}
            iconClassName="size-3 opacity-35 grayscale"
          />
        );
      })}
      {current}
    </span>
  );
}

function SidebarThreadTooltip({
  thread,
  project,
  projectIconFallbacks,
  projectDisplayName,
  environmentLabel,
  environmentMachine,
  providerEntry,
  providerEntryByInstanceId,
  showInstanceBadge,
  modelInstanceId,
  modelLabel,
  branchMismatch,
  terminalStatus,
  terminalProcessCount,
}: {
  thread: SidebarThreadSummary;
  project: ProjectFaviconProject | null;
  projectIconFallbacks: ReadonlyArray<ProjectFaviconProject>;
  projectDisplayName: string | null;
  environmentLabel: string | null;
  environmentMachine: EnvironmentMachineKind;
  providerEntry: SidebarProviderEntry | null;
  providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
  showInstanceBadge: boolean;
  modelInstanceId: string;
  modelLabel: string;
  branchMismatch: {
    threadBranch: string;
    currentBranch: string;
  } | null;
  terminalStatus: TerminalStatusIndicator | null;
  terminalProcessCount: number;
}) {
  const driverKind = providerEntry?.driverKind ?? null;
  const worktreePath = thread.worktreePath?.trim();
  const previousProviderNames = thread.providerInstanceHistory
    .filter((instanceId) => instanceId !== modelInstanceId)
    .map((instanceId) => providerEntryByInstanceId.get(instanceId)?.displayName ?? instanceId);
  const supportsMultiplePullRequests = useSupportsMultiplePullRequests(thread.environmentId);
  const gt = useGT();
  const m = useMessages();
  return (
    <>
      <ThreadHoverCard
        title={thread.title}
        footer={
          supportsMultiplePullRequests && thread.pullRequests.length > 0 ? (
            <div className="border-t border-border/60 pt-2 pl-0.5 text-xs text-muted-foreground">
              <ThreadPullRequestsMiniList
                environmentId={thread.environmentId}
                projectId={thread.projectId}
                pullRequests={thread.pullRequests}
              />
            </div>
          ) : null
        }
      >
        {projectDisplayName ? (
          <div className="flex min-w-0 items-center gap-2">
            {project ? (
              <ProjectFavicon
                project={project}
                fallbackProjects={projectIconFallbacks}
                className="size-3 shrink-0"
              />
            ) : null}
            <div
              className="min-w-0 truncate text-foreground/75"
              dir={textDirection(projectDisplayName)}
            >
              {projectDisplayName}
            </div>
          </div>
        ) : null}
        {environmentLabel ? (
          <div className="flex min-w-0 items-center gap-2">
            <EnvironmentMachineIcon
              kind={environmentMachine}
              className="size-3 shrink-0 stroke-muted-foreground"
            />
            <div
              className="min-w-0 truncate text-foreground/75"
              dir={textDirection(environmentLabel)}
            >
              {environmentLabel}
            </div>
          </div>
        ) : null}
        {thread.branch ? (
          <div className="flex min-w-0 items-center gap-2">
            <GitBranchIcon className="size-3 shrink-0 stroke-muted-foreground" />
            <MiddleTruncate value={thread.branch} className="flex" />
          </div>
        ) : null}
        {worktreePath ? (
          <div className="flex min-w-0 items-center gap-2">
            <FolderGit2Icon className="size-3 shrink-0 stroke-muted-foreground" />
            <MiddleTruncate value={formatWorktreePathForDisplay(worktreePath)} className="flex" />
          </div>
        ) : null}
        <SidebarThreadHostPressureLine environmentId={thread.environmentId} threadId={thread.id} />
        {branchMismatch ? (
          <div className="flex min-w-0 items-start gap-2 text-warning">
            <CircleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0 stroke-current" />
            <div className="min-w-0 flex-1 wrap-break-word">
              <T>You're currently checked out on another branch.</T>
            </div>
          </div>
        ) : null}
        {driverKind ? (
          <div className="flex min-w-0 items-center gap-2">
            <ProviderInstanceIcon
              driverKind={driverKind}
              displayName={
                providerEntry?.displayName ?? thread.runtime?.providerName ?? modelInstanceId
              }
              accentColor={providerEntry?.accentColor}
              acpRegistryAgentId={providerEntry?.acpRegistryAgentId}
              acpRegistryIconUrl={providerEntry?.acpRegistryIconUrl}
              showBadge={showInstanceBadge && providerEntry?.accentColor !== undefined}
              badgeContent="none"
              badgeClassName="h-2 min-w-2 px-0"
              iconClassName="size-3 shrink-0 opacity-60"
            />
            <div className="min-w-0 truncate text-foreground/75">
              {showInstanceBadge && providerEntry
                ? `${modelLabel} · ${providerEntry.displayName}`
                : modelLabel}
            </div>
          </div>
        ) : null}
        {previousProviderNames.length > 0 ? (
          <div className="flex min-w-0 items-center gap-2">
            <ArrowRightLeftIcon className="size-3 shrink-0 stroke-muted-foreground" />
            <div className="min-w-0 truncate text-foreground/75">
              <T>
                Handed off from <Var>{previousProviderNames.join(", ")}</Var>
              </T>
            </div>
          </div>
        ) : null}
        {terminalStatus ? (
          <div className="flex min-w-0 items-center gap-2">
            <TerminalIcon
              aria-hidden
              className={cn("size-3 shrink-0", terminalStatus.colorClass)}
            />
            <div className="min-w-0 truncate text-foreground/75">
              {terminalProcessLabel(terminalProcessCount, m)}
            </div>
          </div>
        ) : null}
        {thread.runtime?.lastError ? (
          <div
            className={cn(
              "flex min-w-0 items-center gap-2",
              thread.runtime.lastErrorClass === "usage_limit" ? "text-warning" : "text-error",
            )}
          >
            <CircleAlertIcon className="size-3 shrink-0 stroke-current" />
            <div className="min-w-0 truncate">
              {thread.runtime.lastErrorClass === "usage_limit"
                ? gt`Usage limit reached`
                : gt`Error occurred`}
            </div>
          </div>
        ) : null}
      </ThreadHoverCard>
    </>
  );
}

function SnoozeMenuButton(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSnooze: (preset: Pick<SnoozePreset, "snoozedUntil">) => void;
  timestampFormat: TimestampFormat;
  environmentId: EnvironmentId;
  /** Set while the thread shows Woke: the button turns into the Woke alarm and the menu leads with Dismiss. */
  onDismissWoke: (() => void) | null;
}) {
  const { open, onOpenChange, onSnooze, timestampFormat, environmentId, onDismissWoke } = props;
  const gt = useGT();
  const messages = useMessages();
  const presets = open
    ? // oxlint-disable-next-line react/purity -- Presets are resolved only while the menu is open, so each opening reads a fresh time.
      resolveSnoozePresets(new Date(), timestampFormat, environmentId, messages)
    : [];
  return (
    <Menu open={open} onOpenChange={onOpenChange}>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <button
                type="button"
                aria-label={onDismissWoke ? gt`Woke from snooze` : gt`Snooze thread`}
                onClick={(event) => event.stopPropagation()}
                onDoubleClick={(event) => event.stopPropagation()}
                className={cn(
                  "inline-flex h-full cursor-pointer items-center gap-0.5 rounded-md bg-transparent px-1.5 text-xs",
                  onDismissWoke
                    ? "text-info-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              />
            }
          />
        }
        label={onDismissWoke ? gt`Woke from snooze` : <T>Snooze thread</T>}
      >
        {onDismissWoke ? (
          <AlarmClockFilledIcon className="size-3" />
        ) : (
          <ClockIcon className="size-3" />
        )}
      </SharedTooltipTrigger>
      <MenuPopup side="bottom" align="end">
        {onDismissWoke ? (
          <>
            <MenuItem
              onClick={(event) => {
                event.stopPropagation();
                onDismissWoke();
              }}
            >
              <T>Dismiss Woke notification</T>
            </MenuItem>
            <MenuSeparator />
          </>
        ) : null}
        {presets.map((preset) => (
          <MenuItem
            key={preset.id}
            onClick={(event) => {
              event.stopPropagation();
              const picked = pickSnoozePreset(presets, preset.id, timestampFormat, environmentId);
              if (picked) onSnooze(picked);
            }}
          >
            {preset.label}
            <MenuItemDetail>{preset.whenLabel}</MenuItemDetail>
          </MenuItem>
        ))}
        {presets.length > 0 ? <MenuSeparator /> : null}
        <MenuItem
          onClick={async (event) => {
            event.stopPropagation();
            const choice = await requestCustomSnooze();
            if (choice) onSnooze(choice);
          }}
        >
          <T>Custom…</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

type SortableThreadRowBag = Pick<
  ReturnType<typeof useSortable>,
  "listeners" | "setNodeRef" | "transform" | "transition" | "isDragging"
>;

export const draftSurfaceClassName = "bg-warning/4 hover:bg-warning/8";
export const draftPenClassName = "size-3 shrink-0 text-warning-foreground";

/** A card's height in rem, from the lines it shows; summed in px at the 16px default. */
export function sidebarCardHeightRem(input: {
  middleFolds: boolean;
  bottomFolds: boolean;
  titleLine: Exclude<SidebarRowLine, "hidden">;
  reservesWrappedTitle: boolean;
}): number {
  return (
    (16 +
      20 +
      (input.middleFolds ? 0 : 24) +
      (input.bottomFolds ? 0 : input.titleLine === "bottom" ? 22 : 18) +
      (input.reservesWrappedTitle ? 20 : 0)) /
    16
  );
}

// useSortable memoizes on its `disabled` object, so a fresh one per render
// re-renders every row and marker on each sidebar update.
/**
 * The offset of the group heading being dragged, set on each of its member rows. The heading
 * writes it in the commit that moves it, so the group moves in one frame. On the list, each move
 * would restyle every row.
 */
export const SIDEBAR_GROUP_DRAG_OFFSET = "--sidebar-group-drag-y";
export const SIDEBAR_SORTABLE_DRAG_DISABLED = { draggable: true } as const;
export const SIDEBAR_SORTABLE_DRAG_ENABLED = { draggable: false } as const;

// Takes the row's props rather than a render function: a closure from the
// sidebar body is new on every sidebar render, which rebuilt the bag and
// re-rendered every memoized row with it.
export function SortableThreadRow(
  props: Omit<SidebarThreadRowProps, "sortable"> & {
    sortableId: string;
    sortableDisabled: boolean;
    contextDrag: boolean;
  },
) {
  const { sortableId, sortableDisabled, contextDrag, ...rowProps } = props;
  const canOperateThread = useEnvironmentScope(
    rowProps.thread.environmentId,
    AuthOrchestrationOperateScope,
  );
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: sortableId,
    disabled:
      sortableDisabled || !canOperateThread
        ? SIDEBAR_SORTABLE_DRAG_DISABLED
        : SIDEBAR_SORTABLE_DRAG_ENABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  // dnd-kit memoizes each field but not the bag, so the memoized row would
  // rerender on every shell update without this.
  const bag = {
    listeners,
    setNodeRef,
    // A drag gives every row a zero offset when it finds its first target. Null keeps the rows
    // that stay in place from rendering again.
    transform: contextDrag || (transform?.y === 0 && transform.scaleY === 1) ? null : transform,
    transition: contextDrag && isDragging ? "transform 150ms ease-out" : transition,
    isDragging: isDragging && !contextDrag,
  };
  // The sidebar arranges rows from quiet shells, which hold still while a
  // thread streams; reading the live shell here re-renders only this row.
  const liveThread = useThreadShell(
    scopeThreadRef(rowProps.thread.environmentId, rowProps.thread.id),
  );
  // A runtime on the arranged copy but not the run-less live shell is the list's launch overlay.
  const thread =
    liveThread === null
      ? rowProps.thread
      : rowProps.thread.runtime !== null
        ? asLaunchingThread(liveThread)
        : liveThread;
  // Keyed by variant so a card/slim switch remounts the row.
  return <SidebarThreadRow key={rowProps.variant} {...rowProps} thread={thread} sortable={bag} />;
}
/** A pipeline parent's step rows: a group its treeitem owns, so the tree reads them as its children. */
function SidebarPipelineSteps(props: {
  id: string;
  threadKey: string;
  steps: ReadonlyArray<PipelineStepRowProps>;
  layout: SidebarThreadRowProps["layout"];
  /** Earlier attempts: how many there are, whether they show, and how many step rows come before the fold row. */
  earlierCount: number;
  earlierExpanded: boolean;
  earlierIndex: number;
  onToggleEarlier: () => void;
}) {
  const showsFold = props.earlierCount > 0;
  const total = props.steps.length + (showsFold ? 1 : 0);
  const rows = props.steps.map((step, index) => (
    <PipelineStepRow
      key={scopedThreadKey(scopeThreadRef(step.thread.environmentId, step.thread.id))}
      {...step}
      layout={props.layout}
      isLastStep={index + (showsFold && index >= props.earlierIndex ? 1 : 0) === total - 1}
    />
  ));
  if (showsFold) {
    rows.splice(
      props.earlierIndex,
      0,
      <li key="earlier-attempts" className="relative list-none">
        <PipelineStepConnector last={props.earlierIndex === props.steps.length} />
        <button
          type="button"
          data-sidebar-action-for={props.threadKey}
          aria-expanded={props.earlierExpanded}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            props.onToggleEarlier();
          }}
          className="flex h-8 w-full cursor-pointer items-center gap-1 ps-9 pe-2.5 text-start text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <ChevronRightIcon
            aria-hidden
            className={cn("size-3.5 transition-transform", props.earlierExpanded && "rotate-90")}
          />
          {props.earlierCount} earlier {props.earlierCount === 1 ? "attempt" : "attempts"}
        </button>
      </li>,
    );
  }
  return (
    <ul id={props.id} role="group" className="flex flex-col">
      {rows}
    </ul>
  );
}

// A quiet rail under the parent's icon with a tick into each step; the last one closes it.
function PipelineStepConnector(props: { last: boolean }) {
  return (
    <>
      <span
        aria-hidden
        className={cn(
          "pointer-events-none absolute start-[1.125rem] top-0 w-px bg-sidebar-border",
          props.last ? "h-1/2" : "h-full",
        )}
      />
      <span
        aria-hidden
        className="pointer-events-none absolute start-[1.125rem] top-1/2 h-px w-2.5 bg-sidebar-border"
      />
    </>
  );
}

/**
 * A pipeline parent's progress: the shared step bar. The chevron shows or hides the step rows.
 */
function SidebarPipelineProgress(props: {
  threadKey: string;
  segments: ReadonlyArray<SidebarPipelineProgressSegment>;
  expanded: boolean;
  /** Whether any step has a row to show. */
  expandable: boolean;
  onToggle: () => void;
  onOpenStep: (threadId: ThreadId) => void;
  className?: string;
}) {
  const gt = useGT();
  const handleToggleClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    props.onToggle();
  };
  return (
    <div className={cn("flex h-4 min-w-0 items-center gap-1.5", props.className)}>
      {props.expandable ? (
        <button
          type="button"
          data-sidebar-action-for={props.threadKey}
          data-sidebar-toggle-for={props.threadKey}
          aria-expanded={props.expanded}
          aria-label={props.expanded ? gt`Hide pipeline steps` : gt`Show pipeline steps`}
          onClick={handleToggleClick}
          className="-ms-0.5 inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <ChevronRightIcon
            aria-hidden
            className={cn("size-3.5 transition-transform", props.expanded && "rotate-90")}
          />
        </button>
      ) : null}
      <PipelineProgressBar segments={props.segments} onOpenStep={props.onOpenStep} />
    </div>
  );
}

/**
 * A pipeline step's row. Steps move with their parent, so they are not sortable;
 * like sortable rows they follow the live shell for their own status.
 */
const PipelineStepRow = memo(function PipelineStepRow(
  props: Omit<SidebarThreadRowProps, "sortable" | "variant">,
) {
  const thread =
    useThreadShell(scopeThreadRef(props.thread.environmentId, props.thread.id)) ?? props.thread;
  return <SidebarThreadRow {...props} variant="step" thread={thread} />;
});

export type SidebarSweepAction = "settle" | "unsettle" | "unsnooze";
const dropVerbBadge: Record<SidebarDropVerb, ReactNode> = {
  pin: (
    <>
      <PinIcon aria-hidden className="size-3" />
      <T>Pin</T>
    </>
  ),
  unpin: (
    <>
      <PinOffIcon aria-hidden className="size-3" />
      <T>Unpin</T>
    </>
  ),
  settle: (
    <>
      <CircleCheckIcon aria-hidden className="size-3" />
      <T>Settle</T>
    </>
  ),
  unsettle: (
    <>
      <Undo2Icon aria-hidden className="size-3" />
      <T>Un-settle</T>
    </>
  ),
  wake: (
    <>
      <AlarmClockOffIcon aria-hidden className="size-3" />
      <T>Wake</T>
    </>
  ),
};

const TOP_STATUS_ICONS = {
  connection: UnplugIcon,
  queued: ClockIcon,
  working: CircleDashedIcon,
  waiting: CircleDotDashedIcon,
  input: CircleHelpFilledIcon,
  action: UserAlertFilledIcon,
  request: UserFilledIcon,
  approval: ShieldAlertFilledIcon,
  failed: CircleAlertFilledIcon,
  done: CircleCheckFilledIcon,
  woke: AlarmClockFilledIcon,
} as const;

export function TopStatusIcon(props: { icon: keyof typeof TOP_STATUS_ICONS; className: string }) {
  const Icon = TOP_STATUS_ICONS[props.icon];
  // Icons center on the line box; Inter's caps sit half a pixel above its middle.
  return <Icon aria-hidden className={cn("shrink-0 -translate-y-[0.5px]", props.className)} />;
}

/** A thread's status as rows show it: label, icon and color. Null when there is nothing to show. */
export function resolveThreadStatusPresentation(
  gt: ReturnType<typeof useGT>,
  input: {
    readonly status: ThreadListStatus;
    /** The thread works on an active goal. */
    readonly goal: boolean;
    readonly woke: boolean;
    readonly unread: boolean;
  },
) {
  return input.status === "preparing" || input.status === "working"
    ? {
        label:
          input.status === "preparing"
            ? gt`Setting up`
            : input.goal
              ? gt({ context: "thread status: working on a goal" })`Goal`
              : gt({ context: "thread status" })`Working`,
        icon: "working" as const,
        className: "text-info-foreground",
      }
    : input.status === "queued"
      ? {
          label: gt({ context: "thread status: waiting for the host" })`Queued`,
          icon: "queued" as const,
          className: "text-muted-foreground",
        }
      : input.status === "waiting"
        ? {
            label: gt({ context: "thread status" })`Waiting`,
            icon: "waiting" as const,
            className: "text-muted-foreground",
          }
        : input.status === "approval"
          ? {
              label: gt({ context: "thread status: needs approval" })`Approval`,
              icon: "approval" as const,
              className: "text-warning-foreground",
            }
          : input.status === "input"
            ? {
                label: gt({ context: "thread status: needs user input" })`Input`,
                icon: "input" as const,
                className: "text-indigo-600 dark:text-indigo-300",
              }
            : input.status === "action"
              ? {
                  label: gt({
                    context:
                      "thread status: the agent waits until the user does something outside the thread",
                  })`Needs you`,
                  icon: "action" as const,
                  className: "text-indigo-600 dark:text-indigo-300",
                }
              : input.status === "request"
                ? {
                    label: gt({ context: "thread status: guest request" })`Request`,
                    icon: "request" as const,
                    className: "text-guest-foreground",
                  }
                : input.status === "limited"
                  ? {
                      label: gt({ context: "thread status: usage limited" })`Limited`,
                      icon: "failed" as const,
                      className: "text-warning-foreground",
                    }
                  : input.status === "failed"
                    ? {
                        label: gt({ context: "thread status" })`Failed`,
                        icon: "failed" as const,
                        className: "text-error-foreground",
                      }
                    : input.woke
                      ? {
                          label: gt({ context: "thread status: woke from snooze" })`Woke`,
                          icon: "woke" as const,
                          className: "text-info-foreground",
                        }
                      : input.unread
                        ? {
                            label: gt({ context: "thread status" })`Done`,
                            icon: "done" as const,
                            className: "text-success-foreground",
                          }
                        : null;
}

type SidebarThreadRowProps = {
  thread: SidebarThreadSummary;
  // "folder" is a one-line row inside a boring sidebar project folder;
  // "folder-multiline" adds the card's top and bottom line items under it.
  // "outline" is a row under a thread group.
  // "step" is a one-line row nested under a pipeline's parent row.
  variant: "card" | "slim" | "folder" | "folder-multiline" | "outline" | "step";
  /** Outline rows: the last row ends the group's connector line. */
  lastInGroup?: boolean | undefined;
  /** The heading of this row's group is being dragged, and the row moves with it. */
  followsGroupDrag?: boolean | undefined;
  /** While this row is dragged: whether the drop puts it in a group. Null when it is not dragged. */
  dragInGroup?: boolean | null | undefined;
  /** Outline rows: the open thread is in this group. */
  activeGroup?: boolean | undefined;
  layout: SidebarRowLayout;
  /** Aggregate of a pipeline parent's steps; replaces a quiet status of the parent's own. */
  stepStatus?: PipelineStepStatus | null | undefined;
  /** Background work has outlived the user's threshold since the last turn ended. */
  possiblyStuck?: boolean | undefined;
  /** A pipeline step's label under its parent; the thread title when unset. */
  stepLabel?: string | undefined;
  /** A step of a live run that will redo it: its finished state is not news, so no unseen "Done". */
  suppressUnseenDone?: boolean | undefined;
  /** An earlier attempt of a step: its number; the row is dimmed. */
  earlierAttempt?: number | undefined;
  /** A pipeline parent's attention badge opens this step thread; null opens the parent, undefined hides the button. */
  attentionThreadId?: ThreadId | null | undefined;
  attentionLabel?: string | undefined;
  /** A pipeline parent's earlier attempts: their count, whether they show, and the step rows before the fold row. */
  pipelineEarlierCount?: number | undefined;
  pipelineEarlierExpanded?: boolean | undefined;
  pipelineEarlierIndex?: number | undefined;
  /** Draws the closing connector on the last step of a pipeline. */
  isLastStep?: boolean | undefined;
  /**
   * A pipeline parent's step rows, drawn inside its row so a drag moves them together. Props,
   * not elements, so the row's memo can compare them.
   */
  pipelineSteps?: ReadonlyArray<PipelineStepRowProps> | undefined;
  /** A pipeline parent's progress bar, one segment per step. Props, like `pipelineSteps`. */
  pipelineProgress?: ReadonlyArray<SidebarPipelineProgressSegment> | undefined;
  /** Whether a pipeline parent shows its step rows; collapsed it shows only the open step. */
  pipelineExpanded?: boolean | undefined;
  onPipelineExpandedChange?: ((threadKey: string, expanded: boolean) => void) | undefined;
  navigationParent?: string | undefined;
  /** Read by the list motion, which fades a row that moves into or out of Working. */
  section?: SidebarSection | undefined;
  variantAction: SidebarSweepAction;
  settlementSupported: boolean;
  snoozeSupported: boolean;
  pinningSupported: boolean;
  multiplePullRequestsSupported: boolean;
  isPinned: boolean;
  sortable?: SortableThreadRowBag | undefined;
  dropVerb: SidebarDropVerb | null;
  dragOverPinned: boolean;
  sweepAction: SidebarSweepAction | null;
  snoozeWakeLabelText: string | null;
  wokeAt: string | null;
  isActive: boolean;
  // Set on the active row only; scrolls it into view when a reveal is owed.
  revealRef?: ((row: HTMLElement, threadKey: string) => (() => void) | undefined) | undefined;
  // Unlike isActive, never true for the ancestor standing in for an open
  // subagent: drafts and PR clicks care about which composer is on screen.
  isRouteThread: boolean;
  // Read at click time; a prop would re-render every row on entering or leaving a thread route.
  readOpensPullRequestsInRightPanel: () => boolean;
  jumpLabel: string | null;
  environmentLabel: string | null;
  environmentMachine: EnvironmentMachineKind;
  project: EnvironmentProject | null;
  /** Projects whose icons the row tries, in order, when its own checkout has none. */
  projectIconFallbacks?: ReadonlyArray<EnvironmentProject> | undefined;
  projectDisplayName: string | null;
  providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
  timestampFormat: TimestampFormat;
  onThreadClick: (event: ReactMouseEvent, threadRef: ScopedThreadRef) => void;
  onThreadActivate: (threadRef: ScopedThreadRef) => void;
  onStartRename: (threadRef: ScopedThreadRef, title: string) => void;
  onRenameTitleChange: (title: string) => void;
  onCommitRename: (threadRef: ScopedThreadRef, title: string) => void;
  onCancelRename: () => void;
  isRenaming: boolean;
  renamingTitle: string;
  onContextMenu: (
    threadRef: ScopedThreadRef,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  onSettle: (threadRef: ScopedThreadRef) => void;
  onActionSweepStart: (
    threadRef: ScopedThreadRef,
    action: SidebarSweepAction,
    event: PointerEvent,
  ) => void;
  onUnsettle: (threadRef: ScopedThreadRef) => void;
  onSnooze: (threadRef: ScopedThreadRef, preset: Pick<SnoozePreset, "snoozedUntil">) => void;
  onUnsnooze: (threadRef: ScopedThreadRef) => void;
  onUnpin: (threadRef: ScopedThreadRef) => void;
  onAcknowledgeWoke: (threadRef: ScopedThreadRef, visitedAt: string) => void;
  onFileDropThreads?: ((threadRef: ScopedThreadRef, files: File[]) => void) | undefined;
  /** A sample row in the layout editor: no live git, pull request or issue lookups, no hover card. */
  preview?: boolean | undefined;
};

export type PipelineStepRowProps = Omit<
  SidebarThreadRowProps,
  | "layout"
  | "sortable"
  | "variant"
  | "pipelineSteps"
  | "attentionThreadId"
  | "attentionLabel"
  | "pipelineEarlierCount"
  | "pipelineEarlierExpanded"
  | "pipelineEarlierIndex"
  | "pipelineProgress"
  | "pipelineExpanded"
  | "onPipelineExpandedChange"
>;

// The progress bar's line under a card's content, or under a one-line row.
const PIPELINE_PROGRESS_HEIGHT_PX = 20;

function shallowEqualProps(left: object, right: object, skip?: ReadonlySet<string>): boolean {
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = Object.keys(leftRecord);
  if (keys.length !== Object.keys(rightRecord).length) return false;
  for (const key of keys) {
    if (!skip?.has(key) && !Object.is(leftRecord[key], rightRecord[key])) return false;
  }
  return true;
}

function shallowEqualPropsList(
  before: ReadonlyArray<object> | undefined,
  after: ReadonlyArray<object> | undefined,
): boolean {
  if (before === after) return true;
  if (before === undefined || after === undefined || before.length !== after.length) return false;
  return before.every((entry, index) => shallowEqualProps(entry, after[index]!));
}

const PIPELINE_LIST_PROPS: ReadonlySet<string> = new Set(["pipelineSteps", "pipelineProgress"]);

// A parent's step and progress props are rebuilt with the sidebar's rows; compare them by value like any row's props.
function sidebarThreadRowPropsEqual(
  previous: SidebarThreadRowProps,
  next: SidebarThreadRowProps,
): boolean {
  return (
    shallowEqualProps(previous, next, PIPELINE_LIST_PROPS) &&
    shallowEqualPropsList(previous.pipelineSteps, next.pipelineSteps) &&
    shallowEqualPropsList(previous.pipelineProgress, next.pipelineProgress)
  );
}

// Mounted only while renaming, so each rename starts uncommitted.
function ThreadRenameInput(props: {
  title: string;
  onTitleChange: (title: string) => void;
  onCommit: () => void;
  onCancel: () => void;
  className?: string | undefined;
}) {
  // Enter and Escape blur the input as it unmounts; that blur must not commit again.
  const settledRef = useRef(false);
  const gt = useGT();
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      settledRef.current = true;
      props.onCommit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      settledRef.current = true;
      props.onCancel();
    }
  };
  return (
    <input
      autoFocus
      value={props.title}
      dir="auto"
      aria-label={gt`Thread title`}
      onChange={(event) => props.onTitleChange(event.target.value)}
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={handleKeyDown}
      onBlur={() => {
        if (!settledRef.current) props.onCommit();
      }}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      className={cn(
        "min-w-0 flex-1 rounded-sm bg-card px-1 text-sm font-medium text-card-foreground outline-none ring-1 ring-inset ring-input focus:ring-foreground",
        props.className,
      )}
    />
  );
}

/** Lines joined into one keep a spacer only where it separates two items. */
function withoutStraySpacers(tokens: ReadonlyArray<SidebarRowToken>) {
  return tokens.filter(
    (token, index) =>
      token.id !== "spacer" ||
      (index > 0 &&
        index < tokens.length - 1 &&
        tokens[index - 1]?.id !== "spacer" &&
        tokens.slice(index + 1).some((next) => next.id !== "spacer")),
  );
}

const NO_INTENT_PREFETCH = {
  onPointerEnter: undefined,
  onPointerLeave: undefined,
  onPointerDown: undefined,
} as const;

export const SidebarThreadRow = memo(function SidebarThreadRow(props: SidebarThreadRowProps) {
  const gt = useGT();
  const messages = useMessages();
  const {
    isRenaming,
    onCancelRename,
    onCommitRename,
    onContextMenu,
    onFileDropThreads,
    onRenameTitleChange,
    onSettle,
    onActionSweepStart,
    onSnooze,
    onStartRename,
    onThreadActivate,
    onThreadClick,
    onUnsettle,
    onUnsnooze,
    onUnpin,
    onAcknowledgeWoke,
    readOpensPullRequestsInRightPanel,
    renamingTitle,
    thread,
    variant,
    variantAction,
  } = props;
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const threadKey = scopedThreadKey(threadRef);
  const stepGroupId = useId();
  const pipelineStepProps = props.pipelineSteps;
  const pipelineStepGroup =
    pipelineStepProps === undefined ? null : (
      <SidebarPipelineSteps
        id={stepGroupId}
        threadKey={threadKey}
        steps={pipelineStepProps}
        layout={props.layout}
        earlierCount={props.pipelineEarlierCount ?? 0}
        earlierExpanded={props.pipelineEarlierExpanded === true}
        earlierIndex={props.pipelineEarlierIndex ?? pipelineStepProps.length}
        onToggleEarlier={() =>
          props.onPipelineExpandedChange?.(
            pipelineEarlierFoldKey(threadKey),
            props.pipelineEarlierExpanded !== true,
          )
        }
      />
    );
  const pipelineProgressSegments = props.pipelineProgress;
  const pipelineExpanded = props.pipelineExpanded === true;
  // Only started steps have rows, so a run with none yet has nothing to expand.
  const pipelineExpandable =
    pipelineProgressSegments?.some((segment) => segment.threadId !== null) ?? false;
  const stepGroupProps = {
    ...(pipelineExpandable ? { "aria-expanded": pipelineExpanded } : {}),
    ...(pipelineStepProps === undefined ? {} : { "aria-owns": stepGroupId }),
  };
  // Nested content-visibility:auto rows can leave the whole list unpainted, so a parent showing
  // its steps renders normally; a collapsed one only grows by its progress bar.
  const pipelineRowStyle = (rowHeightPx: number) =>
    pipelineStepProps !== undefined
      ? { contentVisibility: "visible" as const }
      : pipelineProgressSegments !== undefined
        ? { containIntrinsicSize: `auto ${rowHeightPx + PIPELINE_PROGRESS_HEIGHT_PX}px` }
        : undefined;
  const pipelineProgress = (className: string) =>
    pipelineProgressSegments === undefined ? null : (
      <SidebarPipelineProgress
        threadKey={threadKey}
        segments={pipelineProgressSegments}
        expanded={pipelineExpanded}
        expandable={pipelineExpandable}
        onToggle={() => props.onPipelineExpandedChange?.(threadKey, !pipelineExpanded)}
        onOpenStep={(stepThreadId) =>
          props.onThreadActivate(scopeThreadRef(thread.environmentId, stepThreadId))
        }
        className={className}
      />
    );
  const canOperateThread = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const canTriageThread = !useEnvironmentScopeDenied(
    thread.environmentId,
    AuthOrchestrationOperateScope,
  );
  const pendingSync = useAtomValue(
    threadEnvironment.pendingSyncAtom(thread.environmentId),
    (threads) => threads.has(thread.id),
  );
  const { leaseLiveStatus: leased, rowRef: leaseRowRef } = useSidebarRowSubscriptionLease(
    props.isActive,
  );
  // A preview row draws from its thread alone: its sample checkouts and links don't exist.
  const leaseLiveStatus = leased && !props.preview;
  const { revealRef } = props;
  const rowRef = (row: HTMLElement | null) => {
    const stopReveal = row === null ? undefined : revealRef?.(row, threadKey);
    const releaseLease = leaseRowRef(row);
    if (!stopReveal) return releaseLease;
    return () => {
      stopReveal();
      releaseLease?.();
    };
  };
  const isRegeneratingTitle = thread.titleRegeneration != null;
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[threadKey]);
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt);
  const isSelected = useThreadSelectionStore((state) => state.selectedThreadKeys.has(threadKey));
  const openPrLink = useOpenPrLink();
  const runningTerminalIds = useThreadRunningTerminalIds({
    environmentId: thread.environmentId,
    threadId: thread.id,
  });
  const terminalStatus = terminalStatusFromRunningIds(runningTerminalIds, messages);
  const terminalProcessCount = runningTerminalIds.length;
  const hasUnsentDraft = useThreadHasUnsentDraft(props.isRouteThread ? null : threadRef);
  const handleDiscardDraftClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    discardComposerDraft(threadRef);
  };

  const gitCwd = thread.worktreePath ?? props.project?.workspaceRoot ?? null;
  const linkedPullRequestStatus = useLinkedThreadPullRequestWithSupport(
    thread.environmentId,
    thread.linkedPullRequest,
    leaseLiveStatus,
    thread.pullRequests,
    thread.branchPullRequest,
    thread.projectId,
    props.multiplePullRequestsSupported,
  );
  const branchTarget =
    leaseLiveStatus && (thread.branch != null || thread.worktreePath !== null) && gitCwd !== null
      ? { environmentId: thread.environmentId, cwd: gitCwd }
      : null;
  const gitStatus = useEnvironmentQuery(
    branchTarget === null
      ? null
      : vcsEnvironment.branch({
          environmentId: branchTarget.environmentId,
          input: { cwd: branchTarget.cwd },
        }),
  );
  useAtomMount(vcsBranchRevalidation(branchTarget));
  const visibleGitStatus = useRetainedValue(
    JSON.stringify([thread.environmentId, gitCwd]),
    gitStatus.data,
  );
  const checkoutThread = withoutRemovedCheckout(thread, visibleGitStatus, props.project);
  const pr = linkedPullRequestStatus?.pr ?? null;
  const supportsMultiplePullRequests = props.multiplePullRequestsSupported;
  const currentLinkedPr = supportsMultiplePullRequests
    ? resolveThreadCurrentPullRequestLink(thread.pullRequests)
    : null;

  const isUnread =
    props.suppressUnseenDone !== true && hasUnseenCompletion({ ...thread, lastVisitedAt });
  const status = mergePipelineParentStatus(
    resolveSidebarRowStatus({ ...thread, lastVisitedAt }, props.possiblyStuck === true),
    props.stepStatus ?? null,
  );
  // A run's attention badge opens the step that needs the user, or the parent when it has no thread yet.
  // Slim rows show a time, not a status, so there is no badge to tap.
  const attentionBadge =
    variant !== "step" &&
    variant !== "slim" &&
    props.attentionThreadId !== undefined &&
    isPipelineAttentionStatus(status) &&
    status === props.stepStatus;
  const attentionBadgeLabel =
    props.attentionLabel === undefined || !isPipelineAttentionStatus(status)
      ? `${thread.title} needs your attention`
      : `${props.attentionLabel} needs your ${pipelineAttentionNoun(status)}. Open ${props.attentionLabel}`;
  const handleAttentionClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    props.onThreadActivate(
      props.attentionThreadId == null
        ? threadRef
        : scopeThreadRef(thread.environmentId, props.attentionThreadId),
    );
  };
  const lastVisitedDate = lastVisitedAt === undefined ? null : parseTimestampDate(lastVisitedAt);
  const wokeAtDate = props.wokeAt === null ? null : parseTimestampDate(props.wokeAt);
  const isWoke =
    wokeAtDate !== null &&
    (lastVisitedDate === null || lastVisitedDate < wokeAtDate) &&
    thread.settledOverride !== "settled";
  // A stuck row asks for a look, so it never recedes.
  const shouldRecede =
    status !== "stuck" &&
    shouldRecedeThreadListRow({
      status,
      isUnread,
      isWoke,
      isActive: props.isActive,
      isSelected,
    });
  const runStatus =
    status === "stuck"
      ? {
          label: gt({ context: "thread status" })`Possibly stuck`,
          icon: "waiting" as const,
          className: "text-warning-foreground",
        }
      : resolveThreadStatusPresentation(gt, {
          status,
          goal: thread.goal?.status === "active",
          woke: isWoke,
          unread: isUnread,
        });
  const topStatus =
    status === "connecting" || status === "reconnecting" || status === "offline"
      ? {
          label:
            status === "connecting"
              ? gt`Connecting`
              : status === "reconnecting"
                ? gt`Reconnecting`
                : gt`Offline`,
          icon: "connection" as const,
          className: "text-muted-foreground",
        }
      : runStatus;
  const attentionBadgeButton = (badge: NonNullable<typeof topStatus>, iconClassName: string) => (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          data-sidebar-action-for={threadKey}
          aria-label={attentionBadgeLabel}
          onClick={handleAttentionClick}
          className={cn(
            "inline-flex cursor-pointer items-center gap-1 rounded-sm font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            badge.className,
          )}
        >
          <TopStatusIcon icon={badge.icon} className={iconClassName} />
          {badge.label}
        </button>
      }
      label={
        props.attentionLabel === undefined
          ? gt`Open thread`
          : gt`Open ${{ step: props.attentionLabel }}`
      }
    />
  );
  const isWokeStatus = topStatus?.icon === "woke";

  const branchMismatch = resolveLocalCheckoutBranchMismatch({
    effectiveEnvMode: thread.worktreePath === null ? "local" : "worktree",
    activeWorktreePath: thread.worktreePath,
    activeThreadBranch: thread.branch,
    currentGitBranch: visibleGitStatus?.refName ?? null,
  });
  const prStatus = prStatusIndicator(pr, linkedPullRequestStatus?.sourceControlProvider, messages);

  const modelInstanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
  const providerEntry = props.providerEntryByInstanceId.get(modelInstanceId) ?? null;
  const showInstanceBadge =
    providerEntry !== null &&
    shouldShowInstanceBadge(providerEntry, props.providerEntryByInstanceId.values());
  const selectedModel = providerEntry?.models.find(
    (model) => model.slug === thread.modelSelection.model,
  );
  const modelLabel = selectedModel
    ? getTriggerDisplayModelName(selectedModel, providerEntry?.driverKind)
    : formatModelSlugName(thread.modelSelection.model);

  const projectIconFallbacks = props.projectIconFallbacks ?? [];
  const detailsTooltip = (
    <SidebarThreadTooltip
      thread={checkoutThread}
      project={props.project}
      projectIconFallbacks={projectIconFallbacks}
      projectDisplayName={props.projectDisplayName}
      environmentLabel={props.environmentLabel}
      environmentMachine={props.environmentMachine}
      providerEntry={providerEntry}
      providerEntryByInstanceId={props.providerEntryByInstanceId}
      showInstanceBadge={showInstanceBadge}
      modelInstanceId={modelInstanceId}
      modelLabel={modelLabel}
      branchMismatch={branchMismatch}
      terminalStatus={terminalStatus}
      terminalProcessCount={terminalProcessCount}
    />
  );

  const threadPrefetch = useThreadIntentPrefetch(threadRef);
  // A preview's sample thread does not exist on the server, so hovering it fetches nothing.
  const intentPrefetch = props.preview ? NO_INTENT_PREFETCH : threadPrefetch;
  const handleClick = (event: ReactMouseEvent) => {
    onThreadClick(event, threadRef);
  };
  const wokeAt = isWoke ? props.wokeAt : null;
  const handleDismissWoke = wokeAt === null ? null : () => onAcknowledgeWoke(threadRef, wokeAt);
  const handleContextMenu = (event: ReactMouseEvent) => {
    event.preventDefault();
    onContextMenu(threadRef, { x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
  };
  const handleKeyDown = (event: ReactKeyboardEvent) => {
    if (event.target !== event.currentTarget) return;
    if (
      event.key === "F2" &&
      !isRenaming &&
      readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)
    ) {
      event.preventDefault();
      onStartRename(threadRef, thread.title);
      return;
    }
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    onThreadActivate(threadRef);
  };
  const handleDoubleClick = (event: ReactMouseEvent) => {
    if (
      !readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope) ||
      isRenaming ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    if ((event.target as HTMLElement).closest("button, a, input")) return;
    event.preventDefault();
    onStartRename(threadRef, thread.title);
  };
  const [isFileDragOver, setIsFileDragOver] = useState(false);
  const fileDropHandlers = onFileDropThreads
    ? makeWorkspaceFileDropHandlers({
        setDragActive: (active) => setFileDragActive(setIsFileDragOver, active),
        addFiles: (files) => {
          onFileDropThreads(threadRef, files);
        },
        addFolders: () => {},
      })
    : null;
  const handleSettleClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    onSettle(threadRef);
  };
  const handleActionPointerDown = (event: ReactPointerEvent) => {
    if (!event.isPrimary || event.button !== 0) return;
    event.stopPropagation();
    onActionSweepStart(threadRef, variantAction, event.nativeEvent);
  };
  const handleUnsettleClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    onUnsettle(threadRef);
  };
  const handleUnsnoozeClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    onUnsnooze(threadRef);
  };
  const handleUnpinClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    onUnpin(threadRef);
  };
  const handleSnoozePreset = (preset: Pick<SnoozePreset, "snoozedUntil">) => {
    onSnooze(threadRef, preset);
  };
  const [snoozeMenuOpenRaw, setSnoozeMenuOpen] = useState(false);
  // If the turn isn't queued even at zero message age, no clock reading
  // could make it queued. Skip the clock reset and its extra render as the
  // thread streams. Otherwise keep the clock in state so the compiler can't freeze it.
  const snoozeGateKey = hasQueuedTurnStart(thread, { now: thread.latestUserMessageAt ?? "" })
    ? thread
    : null;
  const [snoozeGateClock, setSnoozeGateClock] = useState(() => ({
    key: snoozeGateKey,
    now: new Date().toISOString(),
  }));
  if (snoozeGateClock.key !== snoozeGateKey) {
    // oxlint-disable-next-line react/purity -- Reseeds the snooze gate clock only in the render-phase adjustment that runs when the thread changes.
    setSnoozeGateClock({ key: snoozeGateKey, now: new Date().toISOString() });
  }
  const snoozeGateNow = snoozeGateClock.now;
  const snoozeGateExpiryMs = hasQueuedTurnStart(thread, { now: snoozeGateNow })
    ? Date.parse(thread.latestUserMessageAt ?? "") + QUEUED_TURN_START_GRACE_MS
    : Number.NaN;
  // A gate still closed past its expiry is held by runtime status, not time,
  // so no clock tick can open it.
  const snoozeGateOpensAt =
    Number.isFinite(snoozeGateExpiryMs) && snoozeGateExpiryMs > Date.parse(snoozeGateNow)
      ? snoozeGateExpiryMs + 50
      : null;
  const snoozeGateOpened = useDeadlinePassed(snoozeGateOpensAt);
  if (snoozeGateOpened && snoozeGateOpensAt !== null) {
    setSnoozeGateClock({ key: snoozeGateKey, now: new Date(snoozeGateOpensAt).toISOString() });
  }
  const showSnoozeButton =
    canTriageThread && props.snoozeSupported && canSnooze(thread, { now: snoozeGateNow });
  // Closing here, not just masking, keeps the menu from reopening when the button returns.
  if (snoozeMenuOpenRaw && !showSnoozeButton) setSnoozeMenuOpen(false);
  const snoozeMenuOpen = snoozeMenuOpenRaw && showSnoozeButton;
  const hasStatusSlotControls = props.settlementSupported || showSnoozeButton || hasUnsentDraft;
  const jumpHintLabel = snoozeMenuOpen ? null : props.jumpLabel;
  const handlePrClick = (event: ReactMouseEvent<HTMLElement>, targetUrl?: string) => {
    const url = targetUrl ?? pr?.url ?? currentLinkedPr?.url;
    if (!url) return;
    const showInRightPanel = targetUrl !== undefined || readOpensPullRequestsInRightPanel();
    const openedInRightPanel = openPrLink(event, url, showInRightPanel ? threadRef : undefined);
    if (openedInRightPanel && showInRightPanel && !props.isRouteThread) {
      onThreadActivate(threadRef);
    }
  };

  const rowSurfaceClassName = cn(
    "group/sidebar-row relative w-full cursor-pointer overflow-hidden rounded-md text-left outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
    variantAction === "unsettle" &&
      !props.isActive &&
      "[&:not(:hover):not(:focus-within)_*:not(.live-activity-focus_*)]:text-secondary-label",
    props.isActive
      ? "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70 forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
      : isSelected || props.sweepAction !== null
        ? "bg-sidebar-row-selected text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70"
        : hasUnsentDraft
          ? cn(draftSurfaceClassName, "text-sidebar-foreground")
          : shouldRecede
            ? "text-sidebar-muted-foreground/75 hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
            : "bg-transparent text-sidebar-foreground hover:bg-sidebar-row-hover",
    shouldRecede &&
      (status === "preparing" || status === "working") &&
      "opacity-70 transition-opacity hover:opacity-100 focus-within:opacity-100 motion-reduce:transition-none",
    isFileDragOver && "ring-1 ring-inset ring-primary/70",
    isFileDragOver && !props.isActive && !isSelected && "bg-sidebar-row-hover",
    props.sortable?.isDragging &&
      "bg-sidebar bg-linear-to-b from-sidebar-row-active to-sidebar-row-active text-sidebar-foreground opacity-100 shadow-lg",
  );
  const sortable = props.sortable;
  const sortableRootProps = sortable
    ? {
        ref: sortable.setNodeRef,
        style: {
          transform: props.followsGroupDrag
            ? `translate3d(0, var(${SIDEBAR_GROUP_DRAG_OFFSET}, 0px), 0)`
            : CSS.Translate.toString(sortable.transform),
          transition: props.followsGroupDrag ? "none" : sortable.transition,
          // A zero-height boundary also makes dnd-kit scale the source to
          // zero. Only projected peers use scaleY as a visibility sentinel.
          visibility:
            !sortable.isDragging && !props.followsGroupDrag && sortable.transform?.scaleY === 0
              ? ("hidden" as const)
              : undefined,
        },
        ...sortable.listeners,
      }
    : { style: undefined };
  const destinationVerb = sortable?.isDragging
    ? props.dropVerb
    : props.sweepAction === "unsnooze"
      ? "wake"
      : props.sweepAction;
  const dragDestination =
    destinationVerb !== null ? (
      <span
        role="status"
        className="pointer-events-none ml-auto inline-flex h-5 shrink-0 items-center gap-1 rounded-sm border border-primary/40 bg-primary/10 px-1.5 text-2xs font-medium text-primary"
      >
        {dropVerbBadge[destinationVerb]}
      </span>
    ) : null;

  const earlierAttemptLabel =
    variant === "step" && props.earlierAttempt !== undefined
      ? pipelineStepLabelWithoutAttempt(props.stepLabel ?? thread.title)
      : null;
  const rowTitle =
    earlierAttemptLabel === null
      ? thread.title
      : `${earlierAttemptLabel} · attempt ${props.earlierAttempt}`;
  const accessibility = resolveSidebarRowAccessibility({
    title: rowTitle,
    statusLabel: pendingSync ? gt`Pending` : (topStatus?.label ?? null),
    projectDisplayName: props.projectDisplayName,
    isActive: props.isActive,
  });

  // A spacer on the title's line takes the free space, so the title keeps its natural width.
  const titleStretches =
    variant !== "card" ||
    !(["top", "middle", "bottom"] as const).some(
      (line) =>
        props.layout[line].some((token) => token.id === "title") &&
        props.layout[line].some((token) => token.id === "spacer"),
    );
  // Cards can let a long title wrap onto a second line; slim and folder rows stay one line.
  const titleWraps =
    variant === "card" &&
    (["top", "middle", "bottom"] as const).some((line) =>
      props.layout[line].some((token) => token.id === "title" && token.form === "wrap"),
    );
  const title = isRenaming ? (
    <ThreadRenameInput
      title={renamingTitle}
      onTitleChange={onRenameTitleChange}
      onCommit={() => onCommitRename(threadRef, renamingTitle)}
      onCancel={onCancelRename}
      // Card lines clip their overflow, so only padded slim and folder rows can let the frame bleed.
      // Stretched, so a spacer on the title's line cannot take half the field.
      className={cn(
        sidebarRowItemFlexClassName({ id: "title", form: null, key: "title" }, true),
        variant !== "card" && "-mx-1",
      )}
    />
  ) : (
    <span
      ref={isRegeneratingTitle ? observeVisibleAnimation : undefined}
      className={cn(
        "min-w-0 text-start text-sm transition-opacity motion-reduce:transition-none",
        sidebarRowItemFlexClassName({ id: "title", form: null, key: "title" }, titleStretches),
        shouldRecede ? "font-normal" : "font-medium",
        isRegeneratingTitle
          ? "relative truncate text-muted-foreground"
          : variant !== "slim"
            ? cn(
                titleWraps ? "line-clamp-2 break-words whitespace-normal" : "truncate",
                shouldRecede
                  ? "text-sidebar-foreground/75 group-hover/sidebar-row:text-sidebar-foreground group-focus-visible/sidebar-row:text-sidebar-foreground"
                  : status === "failed" && !isUnread && !isWoke
                    ? "text-sidebar-foreground/95"
                    : "text-sidebar-foreground",
              )
            : cn(
                "truncate group-focus-within/sidebar-row:text-foreground group-hover/sidebar-row:text-foreground",
                shouldRecede
                  ? "text-secondary-label"
                  : props.isActive ||
                      isWoke ||
                      status === "input" ||
                      status === "action" ||
                      status === "request"
                    ? "text-foreground"
                    : isUnread
                      ? "text-muted-foreground"
                      : "text-secondary-label/70",
              ),
        variant === "step" && props.earlierAttempt !== undefined && "flex",
      )}
      dir={textDirection(thread.title)}
    >
      {variant === "step" ? (
        earlierAttemptLabel === null ? (
          (props.stepLabel ?? thread.title)
        ) : (
          <>
            <span className="min-w-0 truncate">{earlierAttemptLabel}</span>
            <span className="shrink-0 whitespace-pre">
              {` · ${gt({ context: "pipeline step retry" })`attempt ${{ number: props.earlierAttempt }}`}`}
            </span>
          </>
        )
      ) : (
        thread.title
      )}
      {isRegeneratingTitle ? (
        <ActivityShimmerOverlay className="truncate">
          {variant === "step" ? (props.stepLabel ?? thread.title) : thread.title}
        </ActivityShimmerOverlay>
      ) : null}
    </span>
  );

  const prBadgeShape = useSharedThreadPullRequestBadge(
    thread.environmentId,
    thread.projectId,
    supportsMultiplePullRequests ? thread.pullRequests : undefined,
  );
  const openLinkedItems = () => {
    useRightPanelStore.getState().open(threadRef, "pull-requests");
    if (!props.isRouteThread) onThreadActivate(threadRef);
  };
  const prBadge =
    prBadgeShape?.kind === "stack" || pr || currentLinkedPr ? (
      <ThreadPullRequestBadgeControl
        render={<InlineButton />}
        badge={prBadgeShape}
        environmentId={thread.environmentId}
        projectId={thread.projectId}
        pullRequests={thread.pullRequests}
        number={pr?.number ?? currentLinkedPr?.number}
        url={pr?.url ?? currentLinkedPr?.url}
        status={prStatus}
        onOpenList={openLinkedItems}
        onOpenPullRequest={handlePrClick}
        side="right"
      />
    ) : null;
  // The line folds on rows with no issues, so the badge must stay null outside the component.
  const issueBadge =
    (thread.issues?.length ?? 0) > 0 ? (
      <ThreadLinkedIssueBadgeControl
        render={
          <InlineButton
            // Starts from the old capped width (icon and 4rem of key) and grows only into room the
            // line's text (grow-[100]) leaves over, so a long key never squeezes a label.
            className="min-w-0 max-w-max shrink basis-[4.875rem] grow"
          />
        }
        environmentId={thread.environmentId}
        threadRef={threadRef}
        issues={thread.issues ?? []}
        liveStatus={leaseLiveStatus}
        onOpenList={openLinkedItems}
        side="right"
        onActivate={() => {
          if (!props.isRouteThread) onThreadActivate(threadRef);
        }}
      />
    ) : null;
  const terminalStatusIcon = (
    <ThreadTerminalStatusButton
      threadRef={threadRef}
      terminalIds={runningTerminalIds}
      onThreadActivate={onThreadActivate}
    />
  );
  const draftIndicator = hasUnsentDraft ? (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={gt`Unsent draft`}
          data-testid={`sidebar-draft-indicator-${thread.id}`}
          className="inline-flex shrink-0 items-center"
        />
      }
      label={
        <>
          <T>Unsent draft</T>
        </>
      }
    >
      <SquarePenIcon aria-hidden className={draftPenClassName} />
    </SharedTooltipTrigger>
  ) : null;
  const showPin =
    props.isPinned && (!sortable?.isDragging || (props.dragOverPinned && props.dropVerb === null));
  const pinIndicator = showPin ? (
    props.pinningSupported && canOperateThread && !sortable?.isDragging ? (
      <SharedTooltipTrigger
        render={
          <button
            type="button"
            aria-label={gt`Unpin thread`}
            onClick={handleUnpinClick}
            className="group/unpin inline-flex cursor-pointer items-center rounded-sm text-muted-foreground/65 outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
        label={
          <>
            <T>Unpin thread</T>
          </>
        }
      >
        <PinIcon
          aria-hidden
          className="size-3 shrink-0 group-hover/unpin:hidden group-focus-visible/unpin:hidden"
        />
        <PinOffIcon
          aria-hidden
          className="hidden size-3 shrink-0 group-hover/unpin:block group-focus-visible/unpin:block"
        />
      </SharedTooltipTrigger>
    ) : (
      <PinIcon
        aria-label={gt`Pinned`}
        role="img"
        className="size-3 shrink-0 text-muted-foreground/65"
      />
    )
  ) : null;

  const hostPressureIcon = (
    <SidebarThreadHostPressureIcon environmentId={thread.environmentId} threadId={thread.id} />
  );

  const environmentIcon = (
    <EnvironmentMachineIcon
      aria-hidden
      kind={props.environmentMachine}
      className="size-3.5 shrink-0 text-icon-muted"
    />
  );
  // Components are created here rather than in itemNode, where the compiler cannot cache them:
  // a fresh element would re-render each one whenever the row does.
  const projectFavicon = props.project ? (
    <ProjectFavicon
      project={props.project}
      fallbackProjects={projectIconFallbacks}
      className={cn(
        "size-4 shrink-0",
        variant === "outline" &&
          variantAction === "unsettle" &&
          `transition-opacity ${DIMMED_PROJECT_ICON_CLASS_NAME}`,
      )}
    />
  ) : null;
  const compactEnvironment =
    props.environmentLabel === null ? null : (
      <SharedTooltipTrigger
        render={
          <span
            role="img"
            aria-label={props.environmentLabel}
            className="inline-flex shrink-0 items-center"
          />
        }
        side="top"
        label={props.environmentLabel}
      >
        {environmentIcon}
      </SharedTooltipTrigger>
    );
  // A worktree's own icon names its branch too, so icon only keeps it for worktree threads.
  const compactBranch = checkoutThread.worktreePath?.trim() ? (
    <ThreadWorktreeIndicator thread={checkoutThread} />
  ) : checkoutThread.branch ? (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={checkoutThread.branch}
          className="inline-flex shrink-0 items-center"
        />
      }
      side="top"
      label={checkoutThread.branch}
    >
      <GitBranchIcon aria-hidden className="size-3 shrink-0 text-icon-muted" />
    </SharedTooltipTrigger>
  ) : null;
  const worktreeIndicator = <ThreadWorktreeIndicator thread={checkoutThread} />;
  const branchName = checkoutThread.branch ? (
    <MiddleTruncate value={checkoutThread.branch} showTitle={false} />
  ) : null;
  const providerIcon = (
    <SidebarProviderStack
      thread={thread}
      providerEntryByInstanceId={props.providerEntryByInstanceId}
    />
  );
  const activityTime = <RelativeTimeLabel timestamp={resolveThreadActivityTimestamp(thread)} />;
  const runningSubagents = thread.runningSubagentCount ?? 0;
  const subagentsLabel = gt`${plural(
    { count: runningSubagents },
    {
      one: part`${n} subagent running`,
      other: part`${n} subagents running`,
    },
  )}`;
  const subagentsBadge =
    runningSubagents > 0 ? (
      <SharedTooltipTrigger
        render={
          <span
            role="img"
            aria-label={subagentsLabel}
            className="inline-flex shrink-0 items-center gap-1 text-secondary-label text-xs"
          />
        }
        side="top"
        label={subagentsLabel}
      >
        <BotIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
        {runningSubagents}
      </SharedTooltipTrigger>
    ) : null;
  // The status takes the time's place, wherever the layout puts the time.
  const statusNode = pendingSync ? (
    <PendingSyncLabel />
  ) : topStatus ? (
    attentionBadge ? (
      attentionBadgeButton(topStatus, "size-3.5")
    ) : (
      <span className={cn("inline-flex items-center gap-1 font-medium", topStatus.className)}>
        <TopStatusIcon icon={topStatus.icon} className="size-3.5" />
        {/* Not a live region: a collapsed sidebar is inert, so
            BackgroundThreadAnnouncer and the open thread's
            timeline speak status changes instead. */}
        {topStatus.label}
        {status === "preparing" || status === "working" ? (
          <span aria-hidden>
            <WorkingDuration
              environmentId={thread.environmentId}
              startedAt={resolveWorkingStartedAt(thread)}
            />
          </span>
        ) : status === "waiting" ? (
          <span aria-hidden>
            <WorkingDuration
              environmentId={thread.environmentId}
              startedAt={thread.latestRun?.completedAt ?? null}
            />
          </span>
        ) : null}
      </span>
    )
  ) : null;
  const itemNode = (token: SidebarRowToken): ReactNode => {
    switch (token.id) {
      case "projectIcon":
        return projectFavicon;
      case "projectName":
        return props.projectDisplayName ? (
          <span
            className={cn(
              "truncate font-normal text-secondary-label text-xs",
              sidebarRowItemFlexClassName(token, titleStretches),
            )}
            dir={textDirection(props.projectDisplayName)}
          >
            {props.projectDisplayName}
          </span>
        ) : null;
      case "environment":
        if (props.environmentLabel === null) return null;
        return token.form === "compact" ? (
          compactEnvironment
        ) : (
          <span
            className={cn(
              "flex items-center gap-1.5 text-secondary-label text-xs",
              sidebarRowItemFlexClassName(token, titleStretches),
            )}
          >
            {environmentIcon}
            <span className="min-w-0 truncate" dir={textDirection(props.environmentLabel)}>
              {props.environmentLabel}
            </span>
          </span>
        );
      case "branch":
        if (!checkoutThread.branch) return null;
        return token.form === "compact" ? (
          compactBranch
        ) : (
          <span
            className={cn(
              "flex items-center gap-1.5 text-secondary-label text-xs",
              sidebarRowItemFlexClassName(token, titleStretches),
            )}
          >
            {worktreeIndicator}
            <span className="flex min-w-0">{branchName}</span>
          </span>
        );
      case "terminals":
        return runningTerminalIds.length > 0 ? terminalStatusIcon : null;
      case "subagents":
        return subagentsBadge;
      case "pullRequest":
        return prBadge;
      case "issues":
        // Other variants draw the Jira badge after the title. A Jira session's thread always links
        // its issue, so a card shows it here, next to the issue badge.
        if (variant !== "card" || issueBadge === null) return issueBadge;
        return (
          <>
            {issueBadge}
            <JiraAgentThreadIndicator
              environmentId={thread.environmentId}
              threadId={thread.id}
              variant="badge"
            />
          </>
        );
      case "agents":
        return (
          <span aria-hidden className="pointer-events-none inline-flex shrink-0 items-center gap-1">
            {providerIcon}
          </span>
        );
      case "spacer":
        return (
          <span
            className={cn(
              sidebarRowItemFlexClassName(token, titleStretches),
              // An empty spacer still adds a gap, which would cut a truncated title short.
              variant === "card" && "-ml-1.5",
            )}
          />
        );
      case "time":
        return (
          // Inline, the status shrinks last rather than spilling, and its icon matches the line's text.
          <span className="min-w-0 shrink-[0.01] truncate text-secondary-label text-xs tabular-nums [&_svg]:size-3.5">
            {statusNode ?? activityTime}
          </span>
        );
      case "title":
        return (
          <>
            {title}
            {isRegeneratingTitle ? (
              <span role="status" className="sr-only">
                <T>Regenerating title</T>
              </span>
            ) : null}
          </>
        );
    }
  };
  // Each item is built once per render, though line folding asks for it before the line draws it.
  const builtNodes = new Map<string, ReactNode>();
  const nodeFor = (token: SidebarRowToken) => {
    if (!builtNodes.has(token.key)) builtNodes.set(token.key, itemNode(token));
    return builtNodes.get(token.key) ?? null;
  };
  const renderLine = (
    line: Exclude<SidebarRowLine, "hidden">,
    tokens: ReadonlyArray<SidebarRowToken>,
  ) => {
    return tokens
      .map((token) => ({ token, node: nodeFor(token) }))
      .filter((item) => item.node !== null)
      .map((item) => <Fragment key={item.token.key}>{item.node}</Fragment>);
  };
  const titleLine =
    (["top", "middle", "bottom"] as const).find((line) =>
      props.layout[line].some((token) => token.id === "title"),
    ) ?? "middle";
  // Under Fit, a wrapped title takes a second line only when it needs one. Same height reserves it,
  // and so does the top line, where hover controls narrow the title and would make it rewrap.
  const titleGrows = titleWraps && titleLine !== "top" && props.layout.keepLines.length === 0;
  const inFolderVariant = variant !== "card" && variant !== "slim";
  // Folder and outline rows sit under a heading and draw the title themselves: the title's line
  // keeps its other items, and every other line joins one line under it.
  // An outline row ends the line under its title with its pull request and provider icon.
  const endsOutline = (token: SidebarRowToken) =>
    variant === "outline" && (token.id === "pullRequest" || token.id === "agents");
  const withoutFolderItems = (tokens: ReadonlyArray<SidebarRowToken>) =>
    tokens.filter(
      // Folder rows show the time in their own slot.
      (token) =>
        token.id !== "projectIcon" &&
        token.id !== "projectName" &&
        token.id !== "title" &&
        token.id !== "time" &&
        !endsOutline(token),
    );
  const resolvedLines = resolveSidebarRowLines(
    inFolderVariant
      ? {
          lines: {
            top: [],
            middle: withoutFolderItems(props.layout[titleLine]),
            bottom: withoutStraySpacers(
              (["top", "middle", "bottom"] as const)
                .filter((line) => line !== titleLine)
                .flatMap((line) => withoutFolderItems(props.layout[line]))
                .concat(
                  (["pullRequest", "agents"] as const).flatMap((id) =>
                    [...props.layout.top, ...props.layout.middle, ...props.layout.bottom].filter(
                      (token) => endsOutline(token) && token.id === id,
                    ),
                  ),
                ),
            ),
          },
          titleLine: "middle",
          // The merged line keeps whenever any of the card's lines is kept. Outline rows always keep
          // it, so the provider icon stays under the title.
          keepLines: props.layout.keepLines.length > 0 || variant === "outline" ? ["bottom"] : [],
          hasContent: (token) => nodeFor(token) !== null,
        }
      : {
          lines: props.layout,
          titleLine,
          keepLines: props.layout.keepLines,
          hasContent: (token) => nodeFor(token) !== null,
        },
  );
  const middleFolds = resolvedLines.middle === null;
  const bottomFolds = resolvedLines.bottom === null;
  const tokensFor = (line: "top" | "middle" | "bottom") => resolvedLines[line] ?? [];
  // A time that ends the top line sits in the status slot, where hover swaps it for row controls.
  // Read from the layout: agents folded in from another line join after it.
  const slotTime = props.layout.top.at(-1)?.id === "time" ? props.layout.top.at(-1) : undefined;
  const timeInStatusSlot = slotTime !== undefined;
  // A hidden time leaves the status in the corner, so a status never goes missing.
  const statusInSlot = timeInStatusSlot || props.layout.hidden.some((token) => token.id === "time");
  const topTokens = tokensFor("top").filter((token) => token !== slotTime);
  // The pin sits after a leading project icon, where it sat before the line could be arranged.
  const leadingTopTokens = topTokens[0]?.id === "projectIcon" ? 1 : 0;
  const metaLine = bottomFolds ? null : (
    <div
      className={cn(
        // A kept line holds its height with nothing on it.
        "mt-0.5 flex min-h-4 min-w-0 items-center gap-1.5 overflow-x-clip text-secondary-label text-xs",
        // Clipped across only: the line can be shorter than the badge's reach below the icon.
        LINE_BADGE_ROOM_CLASS_NAME,
        titleLine === "bottom" &&
          !inFolderVariant &&
          (titleWraps ? (titleGrows ? "min-h-5 items-start" : "h-10 items-start") : "h-5"),
      )}
    >
      {renderLine("bottom", tokensFor("bottom"))}
    </div>
  );
  const titleLineItems = renderLine("middle", tokensFor("middle"));
  // Matches the rendered height so content-visibility reserves the right space before a row paints.
  // A growing title is hinted at one line: a card that has not painted yet can be one line short.
  // Summed in px at the 16px default, then set in rem so the card grows with the interface font
  // size like its contents do.
  const cardHeight = `${
    sidebarCardHeightRem({
      middleFolds,
      bottomFolds,
      titleLine,
      reservesWrappedTitle: titleWraps && !titleGrows,
    }) + (pipelineProgressSegments === undefined ? 0 : PIPELINE_PROGRESS_HEIGHT_PX / 16)
  }rem`;
  const shows = (id: SidebarRowItemId) => !props.layout.hidden.some((token) => token.id === id);

  if (variant !== "card") {
    const outline = variant === "outline";
    const isStep = variant === "step";
    const multiline = variant === "folder-multiline" || outline;
    const inFolder = variant === "folder" || multiline || isStep;
    // content-visibility clips a box's contents to that box, and an outline row's connector crosses
    // the 1px gap above the row. So an outline row skips its surface, not the whole item. The hint
    // sizes the content box, so the surface's hint leaves out its own block padding.
    const skipOffscreenClassName = cn(
      "[content-visibility:auto]",
      metaLine !== null && multiline
        ? outline
          ? "[contain-intrinsic-size:auto_--spacing(10.5)]"
          : "[contain-intrinsic-size:auto_--spacing(13.5)]"
        : outline
          ? "[contain-intrinsic-size:auto_--spacing(6)]"
          : isStep
            ? "[contain-intrinsic-size:auto_--spacing(8)]"
            : "[contain-intrinsic-size:auto_--spacing(9)]",
    );
    // Outline rows show no time, so the hover controls take their own room instead of covering
    // the traits at the end of the line.
    const controlsTakeRoom = outline && "group-any-hover/sidebar-row:static";
    // The label only steps aside for a control that takes its place.
    const hoverControlRenders =
      variantAction === "unsnooze"
        ? props.snoozeSupported
        : props.settlementSupported || (variantAction !== "unsettle" && showSnoozeButton);
    return (
      <li
        data-thread-item={threadKey}
        data-sidebar-section={props.section}
        {...sortableRootProps}
        {...(fileDropHandlers ?? {})}
        className={cn(
          "list-none",
          !outline && skipOffscreenClassName,
          isStep && "relative",
          props.earlierAttempt !== undefined && "opacity-55",
          sortable?.isDragging && "relative z-20",
          props.followsGroupDrag && "z-20 bg-sidebar",
          // A dragged row sits at the depth the drop gives it.
          (props.dragInGroup ?? outline) && "ps-5",
          outline && "relative",
        )}
        style={pipelineRowStyle(metaLine !== null && multiline ? 54 : 36)}
      >
        {outline && props.dragInGroup !== false ? (
          // One opacity group: the rail and the branch share pixels where they meet, and two
          // translucent lines add up there. It ends at the row surface.
          <span
            aria-hidden
            className={cn(
              "pointer-events-none absolute start-3 -top-px bottom-0 w-2",
              "text-sidebar-foreground",
              props.activeGroup ? "opacity-40" : "opacity-20",
            )}
          >
            {props.lastInGroup ? null : (
              <span className="absolute inset-y-0 start-0 w-px bg-current" />
            )}
            {/* Meets the middle of the title line at any interface font size. */}
            <span className="absolute start-0 top-0 h-[calc(--spacing(4.5)+1px)] w-full rounded-es border-s border-b border-current" />
          </span>
        ) : null}
        {isStep ? <PipelineStepConnector last={props.isLastStep === true} /> : null}
        <ThreadHoverCardTrigger
          card={detailsTooltip}
          disabled={isRenaming || snoozeMenuOpen || sortable?.isDragging || props.preview}
          render={
            <div
              ref={rowRef}
              role="button"
              tabIndex={0}
              data-sidebar-row={threadKey}
              data-sidebar-parent={props.navigationParent}
              aria-label={accessibility.label}
              aria-current={accessibility.current}
              {...stepGroupProps}
              data-testid={
                outline
                  ? "sidebar-row-outline"
                  : inFolder
                    ? "sidebar-row-folder"
                    : "sidebar-row-slim"
              }
              aria-busy={isRegeneratingTitle || undefined}
              className={cn(
                rowSurfaceClassName,
                outline && skipOffscreenClassName,
                multiline
                  ? "flex flex-col justify-center px-2.5 py-1.5"
                  : cn("flex items-center gap-2.5 px-2.5", isStep ? "h-8" : "h-9"),
                // Lines titles up with the folder name, past its chevron and icon.
                outline ? "ps-3" : inFolder && "ps-9",
              )}
              onClick={handleClick}
              onPointerEnter={intentPrefetch.onPointerEnter}
              onPointerLeave={intentPrefetch.onPointerLeave}
              onPointerDown={intentPrefetch.onPointerDown}
              onDoubleClick={handleDoubleClick}
              onKeyDown={handleKeyDown}
              onContextMenu={handleContextMenu}
            />
          }
        >
          {/* `contents` keeps one-line rows a single flex row. */}
          <div className={multiline ? "flex h-6 min-w-0 items-center gap-2.5" : "contents"}>
            {inFolder ? null : (
              <span
                className={cn(
                  "flex shrink-0 items-center transition-opacity",
                  (!props.isActive || variantAction === "unsettle") &&
                    DIMMED_PROJECT_ICON_CLASS_NAME,
                )}
              >
                {props.project ? (
                  <ProjectFavicon
                    project={props.project}
                    fallbackProjects={projectIconFallbacks}
                    className="size-4"
                  />
                ) : null}
              </span>
            )}
            {outline ? projectFavicon : null}
            {draftIndicator}
            {title}
            {outline ? (
              // The title keeps most of the line: a long machine name truncates first.
              <span className="flex max-w-[40%] min-w-0 items-center gap-1.5">
                {titleLineItems}
              </span>
            ) : multiline ? (
              titleLineItems
            ) : null}
            {pinIndicator}
            {hostPressureIcon}
            {multiline || !shows("terminals") ? null : terminalStatusIcon}
            {multiline || !shows("issues") ? null : issueBadge}
            <LinearAgentThreadIndicator
              environmentId={thread.environmentId}
              threadId={thread.id}
              variant="badge"
            />
            <JiraAgentThreadIndicator
              environmentId={thread.environmentId}
              threadId={thread.id}
              variant="badge"
            />
            {isRegeneratingTitle ? (
              <span role="status" className="sr-only">
                <T>Regenerating title</T>
              </span>
            ) : null}
            {sortable?.isDragging ? (
              dragDestination
            ) : (
              <span
                className={cn(
                  "relative ml-auto flex h-6 shrink-0 items-center justify-end",
                  !outline && "min-w-8",
                  props.sweepAction !== null && "hidden",
                  jumpHintLabel && JUMP_HINT_SLOT_CLASS_NAME,
                )}
              >
                <span
                  className={cn(
                    "inline-flex justify-end tabular-nums text-secondary-label transition-opacity",
                    hoverControlRenders &&
                      !attentionBadge &&
                      "group-any-hover/sidebar-row:opacity-0",
                    attentionBadge && "order-last text-xs",
                    // Snooze and Settle are wider than the time, so they take its place instead of
                    // covering the title. Hidden, it must not take their clicks.
                    hoverControlRenders &&
                      ((variantAction === "settle" && showSnoozeButton) || outline) &&
                      "group-any-hover/sidebar-row:pointer-events-none group-any-hover/sidebar-row:absolute group-any-hover/sidebar-row:right-0",
                    // The open menu takes the row's hover, so it holds the label where hover put it.
                    snoozeMenuOpen && "pointer-events-none absolute right-0 opacity-0",
                  )}
                >
                  {pendingSync ? (
                    <span className="text-xs">
                      <PendingSyncLabel />
                    </span>
                  ) : variantAction === "unsnooze" && props.snoozeWakeLabelText !== null ? (
                    <span className="inline-flex items-center gap-1 text-xs text-info-foreground tabular-nums">
                      {/* The clock tells a wake time from an age at a glance. */}
                      <AlarmClockIcon aria-hidden className="size-3" />
                      {props.snoozeWakeLabelText}
                    </span>
                  ) : attentionBadge && topStatus ? (
                    attentionBadgeButton(topStatus, "size-3")
                  ) : (inFolder || isWokeStatus) && topStatus ? (
                    // Folder rows have no status line, so the status takes the time slot.
                    // Outline rows keep the room for the title and show the icon alone.
                    <span
                      className={cn(
                        "inline-flex items-center gap-1 text-xs font-medium",
                        topStatus.className,
                      )}
                    >
                      <TopStatusIcon icon={topStatus.icon} className="size-3" />
                      {outline ? null : topStatus.label}
                    </span>
                  ) : outline ? null : (
                    <span className="text-xs">
                      <RelativeTimeLabel
                        timestamp={
                          variantAction === "unsettle"
                            ? resolveSettledThreadTimestamp(thread)
                            : resolveThreadActivityTimestamp(thread)
                        }
                      />
                    </span>
                  )}
                </span>
                {!hoverControlRenders ? null : variantAction === "unsnooze" ? (
                  <button
                    type="button"
                    aria-label={gt`Wake thread now`}
                    onClick={handleUnsnoozeClick}
                    onPointerDown={handleActionPointerDown}
                    className={cn(
                      "pointer-events-none absolute inset-y-0 right-0 -mr-1 inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:opacity-100",
                      controlsTakeRoom,
                    )}
                  >
                    <AlarmClockOffIcon className="mb-px size-3" />
                  </button>
                ) : variantAction === "unsettle" ? (
                  <SharedTooltipTrigger
                    side="right"
                    render={
                      <button
                        type="button"
                        aria-label={gt`Un-settle thread`}
                        onClick={handleUnsettleClick}
                        onPointerDown={handleActionPointerDown}
                        className={cn(
                          "pointer-events-none absolute inset-y-0 right-0 -mr-1 inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:opacity-100",
                          controlsTakeRoom,
                        )}
                      />
                    }
                    label={
                      <>
                        <T>Un-settle thread</T>
                      </>
                    }
                  >
                    <Undo2Icon className="mb-px size-3.5" />
                  </SharedTooltipTrigger>
                ) : (
                  <span
                    className={cn(
                      "pointer-events-none absolute inset-y-0 right-0 -mr-2 flex items-stretch self-stretch opacity-0 transition-opacity has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:opacity-100",
                      (showSnoozeButton || attentionBadge) && "group-any-hover/sidebar-row:static",
                      controlsTakeRoom,
                      (showSnoozeButton || attentionBadge) && "has-[:focus-visible]:static",
                      snoozeMenuOpen && "pointer-events-auto static opacity-100",
                    )}
                  >
                    {showSnoozeButton ? (
                      <SnoozeMenuButton
                        open={snoozeMenuOpen}
                        onOpenChange={setSnoozeMenuOpen}
                        onSnooze={handleSnoozePreset}
                        timestampFormat={props.timestampFormat}
                        environmentId={thread.environmentId}
                        onDismissWoke={handleDismissWoke}
                      />
                    ) : null}
                    {props.settlementSupported ? (
                      <SharedTooltipTrigger
                        side="right"
                        render={
                          <button
                            type="button"
                            aria-label={gt`Settle thread`}
                            onClick={handleSettleClick}
                            onPointerDown={handleActionPointerDown}
                            className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-2 text-xs text-muted-foreground hover:text-foreground"
                          />
                        }
                        label={
                          <>
                            <T>Settle thread</T>
                          </>
                        }
                      >
                        <CheckIcon className="size-3" />
                      </SharedTooltipTrigger>
                    ) : null}
                  </span>
                )}
                {jumpHintLabel ? <JumpHintBadge label={jumpHintLabel} /> : null}
              </span>
            )}
            {props.sweepAction !== null ? dragDestination : null}
          </div>
          {multiline ? metaLine : null}
        </ThreadHoverCardTrigger>
        {pipelineProgress("pe-2.5 ps-9 pb-1")}
        {pipelineStepGroup}
      </li>
    );
  }

  return (
    <li
      data-thread-item={threadKey}
      data-sidebar-section={props.section}
      {...sortableRootProps}
      {...(fileDropHandlers ?? {})}
      // The hints are the rendered heights inside py-0.5. Revealing the open thread measures rows
      // that have not rendered yet, so a hint off by a pixel lands it a pixel short per row above.
      className={cn(
        "list-none py-0.5 [content-visibility:auto]",
        sortable?.isDragging && "relative z-20",
        props.dragInGroup && "ps-5",
      )}
      style={{
        ...sortableRootProps.style,
        containIntrinsicSize: `auto ${cardHeight}`,
        ...(pipelineStepProps === undefined ? {} : { contentVisibility: "visible" as const }),
      }}
    >
      <ThreadHoverCardTrigger
        card={detailsTooltip}
        disabled={isRenaming || snoozeMenuOpen || sortable?.isDragging || props.preview}
        render={
          <div
            ref={rowRef}
            role="button"
            tabIndex={0}
            data-sidebar-row={threadKey}
            data-sidebar-parent={props.navigationParent}
            aria-label={accessibility.label}
            aria-current={accessibility.current}
            {...stepGroupProps}
            data-testid="sidebar-row-card"
            aria-busy={isRegeneratingTitle || undefined}
            className={rowSurfaceClassName}
            onClick={handleClick}
            onPointerEnter={intentPrefetch.onPointerEnter}
            onPointerLeave={intentPrefetch.onPointerLeave}
            onPointerDown={intentPrefetch.onPointerDown}
            onDoubleClick={handleDoubleClick}
            onKeyDown={handleKeyDown}
            onContextMenu={handleContextMenu}
          />
        }
      >
        {/* Set through a class, not an inline height: without app CSS (browser tests), the
            unstyled contents would overflow a fixed height onto the next card. */}
        <div
          className={cn(
            "relative z-10 px-(--sidebar-row-content-inset) py-(--sidebar-content-inset)",
            titleGrows ? "min-h-(--sidebar-card-height)" : "h-(--sidebar-card-height)",
          )}
          style={{ "--sidebar-card-height": cardHeight } as CSSProperties}
        >
          <div
            className={cn(
              "flex min-w-0 gap-1.5",
              titleWraps && titleLine === "top" ? "h-10 items-start" : "h-5 items-center",
            )}
          >
            {/* Clipped, so a crowded line cannot push the status slot and its hover controls out of
                the card. */}
            <div
              className={cn(
                "flex min-w-0 flex-1 items-center gap-1.5 overflow-x-clip",
                LINE_BADGE_ROOM_CLASS_NAME,
              )}
            >
              {draftIndicator}
              {renderLine("top", topTokens.slice(0, leadingTopTokens))}
              {/* Left of the status slot, the pin would slide when hover swaps the
                  label for the wider row controls. */}
              {pinIndicator}
              {hostPressureIcon}
              {renderLine("top", topTokens.slice(leadingTopTokens))}
            </div>
            {sortable?.isDragging ? (
              dragDestination
            ) : (
              <span
                className={cn(
                  "group/sidebar-status-slot relative ml-auto flex h-5 shrink-0 items-stretch justify-end text-xs",
                  props.sweepAction !== null && "hidden",
                  jumpHintLabel && JUMP_HINT_SLOT_CLASS_NAME,
                )}
              >
                <span
                  className={cn(
                    // With no controls to swap in, the label stays put and hover cannot reflow the title.
                    !hasStatusSlotControls
                      ? undefined
                      : attentionBadge && statusInSlot && !pendingSync
                        ? "pointer-events-auto"
                        : cn(
                            "pointer-events-none group-has-[:focus-visible]/sidebar-status-slot:absolute group-has-[:focus-visible]/sidebar-status-slot:right-0 group-has-[:focus-visible]/sidebar-status-slot:opacity-0 group-any-hover/sidebar-row:absolute group-any-hover/sidebar-row:right-0 group-any-hover/sidebar-row:opacity-0",
                            // The open menu takes the row's hover, so it holds the label where hover
                            // put it.
                            snoozeMenuOpen && "absolute right-0 opacity-0",
                          ),
                    "flex items-center self-center justify-self-end tabular-nums text-secondary-label",
                    // Row controls appear beside the badge, not where it sat.
                    attentionBadge && "order-last",
                    snoozeMenuOpen && "pointer-events-none absolute right-0 opacity-0",
                  )}
                >
                  {statusInSlot && statusNode !== null ? (
                    statusNode
                  ) : timeInStatusSlot ? (
                    <RelativeTimeLabel timestamp={resolveThreadActivityTimestamp(thread)} />
                  ) : null}
                </span>
                {hasStatusSlotControls ? (
                  <span
                    className={cn(
                      // Mouse clicks leave Settle focused; focus-within would pin controls over
                      // the status label after the pointer leaves. Use focus-visible instead.
                      "pointer-events-none absolute inset-y-0 right-0 flex items-stretch opacity-0 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:static has-[:focus-visible]:opacity-100 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:static group-any-hover/sidebar-row:opacity-100",
                      snoozeMenuOpen && "pointer-events-auto static opacity-100",
                    )}
                  >
                    {hasUnsentDraft ? (
                      <SharedTooltipTrigger
                        render={
                          <button
                            type="button"
                            aria-label={gt`Discard draft`}
                            onClick={handleDiscardDraftClick}
                            className="inline-flex cursor-pointer items-center rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:text-foreground"
                          />
                        }
                        label={
                          <>
                            <T>Discard draft</T>
                          </>
                        }
                      >
                        <XIcon className="size-3.5" />
                      </SharedTooltipTrigger>
                    ) : null}
                    {showSnoozeButton ? (
                      <SnoozeMenuButton
                        open={snoozeMenuOpen}
                        onOpenChange={setSnoozeMenuOpen}
                        onSnooze={handleSnoozePreset}
                        timestampFormat={props.timestampFormat}
                        environmentId={thread.environmentId}
                        onDismissWoke={handleDismissWoke}
                      />
                    ) : null}
                    {props.settlementSupported ? (
                      <SharedTooltipTrigger
                        side="right"
                        render={
                          <button
                            type="button"
                            aria-label={gt`Settle thread`}
                            onClick={handleSettleClick}
                            onPointerDown={handleActionPointerDown}
                            className={cn(
                              "inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:text-foreground",
                              // The badge sits after Settle, so Settle no longer reaches into the edge.
                              !attentionBadge && "-mr-1",
                            )}
                          />
                        }
                        label={
                          <>
                            <T>Settle thread</T>
                          </>
                        }
                      >
                        <CheckIcon className="size-3.5" />
                        <T>Settle</T>
                      </SharedTooltipTrigger>
                    ) : null}
                  </span>
                ) : null}
                {jumpHintLabel ? <JumpHintBadge label={jumpHintLabel} /> : null}
              </span>
            )}
            {props.sweepAction !== null ? dragDestination : null}
          </div>
          {middleFolds ? null : (
            <div
              className={cn(
                "mt-1 flex min-w-0 gap-1.5 overflow-hidden",
                LINE_BADGE_ROOM_CLASS_NAME,
                titleWraps && titleLine === "middle"
                  ? titleGrows
                    ? "min-h-5 items-start"
                    : "h-10 items-start"
                  : "h-5 items-center",
              )}
            >
              {titleLineItems}
            </div>
          )}
          {metaLine}
          {pipelineProgress("mt-1")}
        </div>
      </ThreadHoverCardTrigger>
      {pipelineStepGroup}
    </li>
  );
}, sidebarThreadRowPropsEqual);

const scrollHighlightedResultIntoView = (node: HTMLLIElement | null) => {
  node?.scrollIntoView({ block: "nearest" });
};

export const SidebarSearchResultRow = memo(function SidebarSearchResultRow(props: {
  isSettled: boolean;
  thread: SidebarThreadSummary;
  project: EnvironmentProject | null;
  projectIconFallbacks?: ReadonlyArray<EnvironmentProject> | undefined;
  projectDisplayName: string | null;
  environmentLabel: string | null;
  environmentMachine: EnvironmentMachineKind;
  providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
  isHighlighted: boolean;
  scrollIntoView: boolean;
  isRouteActive: boolean;
  resultId: string;
  searchMatch: EnvironmentThreadSearchMatch | null;
  searchQuery: string;
  /** The query `searchMatch` was found for, which lags `searchQuery` while a search runs. */
  searchMatchQuery?: string;
  onHighlight: () => void;
  onSelect: () => void;
  onContextMenu: (
    threadRef: ScopedThreadRef,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  onFileDropThreads: (threadRef: ScopedThreadRef, files: File[]) => void;
}) {
  const messages = useMessages();
  const thread =
    useThreadShell(scopeThreadRef(props.thread.environmentId, props.thread.id)) ?? props.thread;
  const accessibility = resolveSidebarRowAccessibility({
    title: thread.title,
    statusLabel: null,
    projectDisplayName: props.projectDisplayName,
    isActive: props.isRouteActive,
  });
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  // Results only drag out as chat context; the row keeps its own listbox attributes.
  const { listeners: dragListeners, setNodeRef: setDragNodeRef } = useDraggable({
    id: scopedThreadKey(threadRef),
  });
  const { leaseLiveStatus, rowRef: leaseRowRef } = useSidebarRowSubscriptionLease(
    props.isHighlighted || props.isRouteActive,
  );
  const isRegeneratingTitle = thread.titleRegeneration != null;
  const rowRef = (row: HTMLElement | null) => {
    setDragNodeRef(row);
    return leaseRowRef(row);
  };
  const gitCwd = thread.worktreePath ?? props.project?.workspaceRoot ?? null;
  const branchTarget =
    leaseLiveStatus && (thread.branch != null || thread.worktreePath !== null) && gitCwd !== null
      ? { environmentId: thread.environmentId, cwd: gitCwd }
      : null;
  const gitStatus = useEnvironmentQuery(
    branchTarget === null
      ? null
      : vcsEnvironment.branch({
          environmentId: branchTarget.environmentId,
          input: { cwd: branchTarget.cwd },
        }),
  );
  useAtomMount(vcsBranchRevalidation(branchTarget));
  const visibleGitStatus = useRetainedValue(
    JSON.stringify([thread.environmentId, gitCwd]),
    gitStatus.data,
  );
  const checkoutThread = withoutRemovedCheckout(thread, visibleGitStatus, props.project);
  const projectIconFallbacks = props.projectIconFallbacks ?? [];
  const branchMismatch = resolveLocalCheckoutBranchMismatch({
    effectiveEnvMode: thread.worktreePath === null ? "local" : "worktree",
    activeWorktreePath: thread.worktreePath,
    activeThreadBranch: thread.branch,
    currentGitBranch: visibleGitStatus?.refName ?? null,
  });
  const modelInstanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
  const providerEntry = props.providerEntryByInstanceId.get(modelInstanceId) ?? null;
  const showInstanceBadge =
    providerEntry !== null &&
    shouldShowInstanceBadge(providerEntry, props.providerEntryByInstanceId.values());
  const selectedModel = providerEntry?.models.find(
    (model) => model.slug === thread.modelSelection.model,
  );
  const modelLabel = selectedModel
    ? getTriggerDisplayModelName(selectedModel, providerEntry?.driverKind)
    : thread.modelSelection.model;
  const runningTerminalIds = useThreadRunningTerminalIds({
    environmentId: thread.environmentId,
    threadId: thread.id,
  });
  const terminalStatus = terminalStatusFromRunningIds(runningTerminalIds, messages);
  const [isFileDragOver, setIsFileDragOver] = useState(false);
  const onFileDropThreads = props.onFileDropThreads;
  const fileDropHandlers = makeWorkspaceFileDropHandlers({
    setDragActive: (active) => setFileDragActive(setIsFileDragOver, active),
    addFiles: (files) => {
      onFileDropThreads(threadRef, files);
    },
    addFolders: () => {},
  });
  return (
    <li
      ref={props.scrollIntoView ? scrollHighlightedResultIntoView : undefined}
      role="presentation"
      className="list-none"
      {...fileDropHandlers}
    >
      <ThreadHoverCardTrigger
        card={
          <SidebarThreadTooltip
            thread={checkoutThread}
            project={props.project}
            projectIconFallbacks={projectIconFallbacks}
            projectDisplayName={props.projectDisplayName}
            environmentLabel={props.environmentLabel}
            environmentMachine={props.environmentMachine}
            providerEntry={providerEntry}
            providerEntryByInstanceId={props.providerEntryByInstanceId}
            showInstanceBadge={showInstanceBadge}
            modelInstanceId={modelInstanceId}
            modelLabel={modelLabel}
            branchMismatch={branchMismatch}
            terminalStatus={terminalStatus}
            terminalProcessCount={runningTerminalIds.length}
          />
        }
        render={
          <button
            ref={rowRef}
            id={props.resultId}
            type="button"
            role="option"
            tabIndex={-1}
            aria-selected={props.isHighlighted}
            aria-current={accessibility.current}
            aria-describedby={`${props.resultId}-pr`}
            aria-label={accessibility.label}
            {...dragListeners}
            onMouseMove={props.onHighlight}
            // Focus stays in the search box, as for Enter. A focused result would lose focus as
            // the results close, and its recovery scrolls the list away from the opened thread.
            // dnd-kit ignores a prevented press, so the drag listener runs first.
            onPointerDown={(event) => {
              dragListeners?.onPointerDown?.(event);
              event.preventDefault();
            }}
            onClick={props.onSelect}
            onContextMenu={(event) => {
              event.preventDefault();
              props.onContextMenu(
                threadRef,
                { x: event.clientX, y: event.clientY },
                contextMenuSourceOf(event),
              );
            }}
            className={cn(
              "group/sidebar-row group/v2-row flex min-h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-1 text-left text-sm outline-none",
              props.isHighlighted || props.isRouteActive
                ? "bg-sidebar-row-active text-sidebar-foreground"
                : "text-sidebar-muted-foreground/75 hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
              isFileDragOver && "ring-1 ring-inset ring-primary/70",
              isFileDragOver && !props.isRouteActive && "bg-sidebar-row-hover",
            )}
          />
        }
      >
        {props.project ? (
          <ProjectFavicon
            project={props.project}
            fallbackProjects={projectIconFallbacks}
            className={cn(
              "size-4 shrink-0 transition-opacity",
              props.isSettled &&
                !props.isRouteActive &&
                !props.isHighlighted &&
                "opacity-40 grayscale group-hover/sidebar-row:opacity-100 group-hover/sidebar-row:grayscale-0",
            )}
          />
        ) : null}
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center gap-2.5">
            <span
              ref={isRegeneratingTitle ? observeVisibleAnimation : undefined}
              className={cn(
                "min-w-0 flex-1 truncate",
                props.isSettled ? "font-normal" : "font-medium",
                isRegeneratingTitle
                  ? "relative text-muted-foreground"
                  : props.isSettled && !props.isHighlighted && !props.isRouteActive
                    ? "text-secondary-label/70 group-hover/sidebar-row:text-foreground"
                    : "text-foreground",
              )}
            >
              {thread.title}
              {isRegeneratingTitle ? (
                <ActivityShimmerOverlay className="truncate">{thread.title}</ActivityShimmerOverlay>
              ) : null}
            </span>
            <span id={`${props.resultId}-pr`} className="contents">
              <ThreadSearchPullRequestNumber
                thread={thread}
                query={props.searchQuery}
                enabled={leaseLiveStatus}
                settled={props.isSettled}
              />
            </span>
            <span className="min-w-8 shrink-0 text-right text-xs text-muted-foreground/55 tabular-nums">
              <RelativeTimeLabel timestamp={resolveThreadActivityTimestamp(thread)} />
            </span>
          </span>
          {props.searchMatch ? (
            <ThreadSearchMatchExcerpt
              match={{
                source: props.searchMatch.source,
                snippet: props.searchMatch.snippet,
                query: props.searchMatchQuery ?? props.searchQuery,
              }}
            />
          ) : null}
        </span>
      </ThreadHoverCardTrigger>
    </li>
  );
});
