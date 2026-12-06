import { useSharedThreadPullRequestBadge } from "~/state/pullRequests";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { asLaunchingThread } from "@t3tools/client-runtime/state/thread-inbox";
import { ThreadHoverCard, ThreadHoverCardTrigger } from "../ThreadHoverCard";
import { ThreadTerminalStatusButton } from "../ThreadStatusIndicators";
import { discardComposerDraft } from "../../lib/discardComposerDraft";
import { formatWorktreePathForDisplay } from "../../worktreeCleanup";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { requestCustomSnooze } from "../CustomSnoozeDialog";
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
  AuthOrchestrationOperateScope,
  type ContextMenuSource,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type ScopedThreadRef,
} from "@t3tools/contracts";

import type { TimestampFormat } from "@t3tools/contracts/settings";
import {
  AlarmClockIcon,
  AlarmClockOffIcon,
  ArrowRightLeftIcon,
  BotIcon,
  CheckIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotDashedIcon,
  ClockIcon,
  FolderGit2Icon,
  GitBranchIcon,
  MessageCircleQuestionIcon,
  PinIcon,
  PinOffIcon,
  ShieldQuestionIcon,
  SquarePenIcon,
  TerminalIcon,
  Undo2Icon,
  UnplugIcon,
  UserRoundIcon,
  XIcon,
} from "lucide-react";
import {
  memo,
  Fragment,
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
import { useSidebarLinkedIssueState } from "../../state/issues";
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
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  shouldRecedeThreadListRow,
} from "@t3tools/client-runtime/state/thread-status";
import {
  animateSidebarLayoutChanges,
  resolveSidebarRowAccessibility,
  type SidebarDropVerb,
  resolveThreadLastVisitedAt,
  resolveWorkingStartedAt,
  useRetainedValue,
  withoutRemovedCheckout,
  useSidebarRowSubscriptionLease,
  setFileDragActive,
} from "../Sidebar.logic";
import { resolveLocalCheckoutBranchMismatch } from "../BranchToolbar.logic";
import {
  LINKED_ITEMS_PREVIEW_LIMIT,
  LinkedItemsOverflow,
  ThreadLinkBadge,
  ThreadPullRequestBadgeControl,
  ThreadPullRequestsMiniList,
  ThreadWorktreeIndicator,
  prStatusIndicator,
  resolveThreadPullRequestBadgePresentation,
  terminalStatusFromRunningIds,
  type TerminalStatusIndicator,
  useLinkedThreadPullRequestWithSupport,
  ThreadSearchPullRequestNumber,
} from "../ThreadStatusIndicators";
import { pickSnoozePreset, resolveSnoozePresets, type SnoozePreset } from "../Sidebar.snooze";
import { useThreadShell } from "../../state/entities";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { ThreadSearchMatchExcerpt } from "../ThreadSearchMatch";
import { SlackThreadBadge, resolveThreadDisplayTitle } from "../SlackThreadBadge";
import { useSwipeAction, type SwipeDirection } from "../../hooks/useSwipeAction";
import { useLongPress } from "../../hooks/useLongPress";
import { composePointerHandlers, isGesturePointer } from "../../hooks/touchGestures";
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
import { ThreadDetailsIssueRows } from "../chat/ThreadDetailsIssueRows";
import { IssueGlyph, issueStatePresentation } from "../issue/issuePresentation";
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

export const JUMP_HINT_SLOT_CLASS_NAME =
  "[&>:not([data-jump-hint])]:invisible [&>:not([data-jump-hint])]:absolute";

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
            <div className="min-w-0 truncate text-foreground/75">{projectDisplayName}</div>
          </div>
        ) : null}
        {environmentLabel ? (
          <div className="flex min-w-0 items-center gap-2">
            <EnvironmentMachineIcon
              kind={environmentMachine}
              className="size-3 shrink-0 stroke-muted-foreground"
            />
            <div className="min-w-0 truncate text-foreground/75">{environmentLabel}</div>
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

export function SnoozeMenuButton(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSnooze: (preset: Pick<SnoozePreset, "snoozedUntil">) => void;
  timestampFormat: TimestampFormat;
  environmentId: EnvironmentId;
  /** For surfaces where the muted sidebar-row look would not read. */
  triggerClassName?: string;
}) {
  const { open, onOpenChange, onSnooze, timestampFormat, environmentId, triggerClassName } = props;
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
                aria-label={gt`Snooze thread`}
                onClick={(event) => event.stopPropagation()}
                onDoubleClick={(event) => event.stopPropagation()}
                className={
                  triggerClassName ??
                  "inline-flex h-full cursor-pointer items-center gap-0.5 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:text-foreground"
                }
              />
            }
          />
        }
        label={
          <>
            <T>Snooze thread</T>
          </>
        }
      >
        <ClockIcon className="size-3" />
      </SharedTooltipTrigger>
      <MenuPopup side="bottom" align="end">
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

// Touch cards are 14px taller for the bigger text and finger targets.
const TOUCH_CARD_EXTRA_REM = 0.875;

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
export const SIDEBAR_SORTABLE_DRAG_DISABLED = { draggable: true } as const;
const SIDEBAR_SORTABLE_DRAG_ENABLED = { draggable: false } as const;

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
    transform: contextDrag ? null : transform,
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
  working: CircleDashedIcon,
  waiting: CircleDotDashedIcon,
  input: MessageCircleQuestionIcon,
  request: UserRoundIcon,
  approval: ShieldQuestionIcon,
  failed: CircleAlertIcon,
  done: CircleCheckIcon,
  woke: AlarmClockIcon,
} as const;

function TopStatusIcon(props: { icon: keyof typeof TOP_STATUS_ICONS; className: string }) {
  const Icon = TOP_STATUS_ICONS[props.icon];
  return <Icon aria-hidden className={cn("shrink-0", props.className)} />;
}

/** Row-only context the list's menu can't derive from the shell. */
export interface ThreadContextMenuExtras {
  // Touch rows show their PR as a passive label, so press-and-hold (and a
  // mouse right-click on a touch row) offers it from the menu instead.
  readonly openPullRequest?: { readonly label: string; readonly open: () => void };
  // Touch rows render Woke as a passive label (a tap must open the thread),
  // so dismissing the wake moves into the hold menu.
  readonly acknowledgeWoke?: { readonly open: () => void };
}

type ThreadRowSwipeAction = "snooze" | SidebarSweepAction;

// Touch layout: fingers swipe and hold instead of reordering, so only the
// mouse picks rows up (dnd-kit would otherwise claim the horizontal swipe).
function touchGatedSortableListeners(
  listeners: SortableThreadRowBag["listeners"] | undefined,
  touchLayout: boolean,
): SortableThreadRowBag["listeners"] | undefined {
  if (!touchLayout || !listeners?.onPointerDown) return listeners;
  const onPointerDown = listeners.onPointerDown;
  return {
    ...listeners,
    onPointerDown: (event: ReactPointerEvent) => {
      if (isGesturePointer(event.pointerType)) return;
      onPointerDown(event);
    },
  };
}

const SWIPE_REVEAL_PRESENTATION = {
  snooze: { label: "Snooze", Icon: ClockIcon, className: "bg-blue-600 dark:bg-blue-500" },
  settle: { label: "Settle", Icon: CheckIcon, className: "bg-emerald-600 dark:bg-emerald-500" },
  unsettle: { label: "Un-settle", Icon: Undo2Icon, className: "bg-slate-500 dark:bg-slate-600" },
  unsnooze: { label: "Wake", Icon: AlarmClockOffIcon, className: "bg-amber-600 dark:bg-amber-500" },
} satisfies Record<ThreadRowSwipeAction, unknown>;

/**
 * The colored strip a swiped touch row uncovers. It only ever spans the
 * exposed gap (never sits under the row), so translucent row surfaces don't
 * show it through at rest.
 */
function SwipeReveal(props: { action: ThreadRowSwipeAction; offset: number; armed: boolean }) {
  const { label, Icon, className } = SWIPE_REVEAL_PRESENTATION[props.action];
  const fromLeft = props.offset > 0;
  return (
    <div
      aria-hidden
      className={cn(
        "pointer-events-none absolute inset-y-0 flex items-center overflow-hidden rounded-md px-4 text-sm font-semibold text-white",
        fromLeft ? "left-0 justify-start" : "right-0 justify-end",
        className,
      )}
      style={{ width: Math.abs(props.offset) }}
    >
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-2 transition-transform duration-150 motion-reduce:transition-none",
          props.armed ? "scale-110" : "opacity-80",
        )}
      >
        <Icon className="size-5" />
        {label}
      </span>
    </div>
  );
}

// Touch rows have no PR button; a synthetic plain click reuses the badge's
// own open path (right panel beside a thread, PR page otherwise).
const SYNTHETIC_PLAIN_CLICK = {
  currentTarget: null,
  metaKey: false,
  ctrlKey: false,
  preventDefault: () => {},
  stopPropagation: () => {},
} as unknown as ReactMouseEvent<HTMLElement>;

type SidebarThreadRowProps = {
  thread: SidebarThreadSummary;
  // "folder" is a one-line row inside a boring sidebar project folder;
  // "folder-multiline" adds the card's top and bottom line items under it.
  variant: "card" | "slim" | "folder" | "folder-multiline";
  layout: SidebarRowLayout;
  navigationParent?: string | undefined;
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
    extras?: ThreadContextMenuExtras,
  ) => void;
  // Touch layout replaces every inline row button with gestures: swipe
  // left to snooze, right for the row's lifecycle action, press-and-hold
  // for the menu. Optional so the layout editor's sample rows stay mouse rows.
  touchLayout?: boolean | undefined;
  // Swipe-left snooze opens the list's big-target picker (one dialog, not
  // one per row).
  onRequestSnoozePicker?: ((threadRef: ScopedThreadRef, title: string) => void) | undefined;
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
        "min-w-0 flex-1 rounded-sm bg-card px-1 text-sm font-medium text-card-foreground outline-none ring-1 ring-inset ring-input focus:ring-foreground touch:text-base",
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
    onAcknowledgeWoke,
    onFileDropThreads,
    onRenameTitleChange,
    onRequestSnoozePicker,
    onSettle,
    onActionSweepStart,
    onSnooze,
    onStartRename,
    onThreadActivate,
    onThreadClick,
    onUnsettle,
    onUnsnooze,
    onUnpin,
    readOpensPullRequestsInRightPanel,
    renamingTitle,
    thread,
    touchLayout = false,
    variant,
    variantAction,
  } = props;
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const threadKey = scopedThreadKey(threadRef);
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

  const isUnread = hasUnseenCompletion({ ...thread, lastVisitedAt });
  const status = resolveThreadListRowStatus({ ...thread, lastVisitedAt });
  const lastVisitedDate = lastVisitedAt === undefined ? null : parseTimestampDate(lastVisitedAt);
  const wokeAtDate = props.wokeAt === null ? null : parseTimestampDate(props.wokeAt);
  const isWoke =
    wokeAtDate !== null &&
    (lastVisitedDate === null || lastVisitedDate < wokeAtDate) &&
    thread.settledOverride !== "settled";
  const shouldRecede = shouldRecedeThreadListRow({
    status,
    isUnread,
    isWoke,
    isActive: props.isActive,
    isSelected,
  });
  const runStatus =
    status === "preparing" || status === "working"
      ? {
          label:
            status === "preparing"
              ? gt`Setting up`
              : thread.goal?.status === "active"
                ? gt({ context: "thread status: working on a goal" })`Goal`
                : gt({ context: "thread status" })`Working`,
          icon: "working" as const,
          className: "text-info-foreground",
        }
      : status === "waiting"
        ? {
            label: gt({ context: "thread status" })`Waiting`,
            icon: "waiting" as const,
            className: "text-muted-foreground",
          }
        : status === "approval"
          ? {
              label: gt({ context: "thread status: needs approval" })`Approval`,
              icon: "approval" as const,
              className: "text-warning-foreground",
            }
          : status === "input"
            ? {
                label: gt({ context: "thread status: needs user input" })`Input`,
                icon: "input" as const,
                className: "text-indigo-600 dark:text-indigo-300",
              }
            : status === "request"
              ? {
                  label: gt({ context: "thread status: guest request" })`Request`,
                  icon: "request" as const,
                  className: "text-guest-foreground",
                }
              : status === "limited"
                ? {
                    label: gt({ context: "thread status: usage limited" })`Limited`,
                    icon: "failed" as const,
                    className: "text-warning-foreground",
                  }
                : status === "failed"
                  ? {
                      label: gt({ context: "thread status" })`Failed`,
                      icon: "failed" as const,
                      className: "text-error-foreground",
                    }
                  : isWoke
                    ? {
                        label: gt({ context: "thread status: woke from snooze" })`Woke`,
                        icon: "woke" as const,
                        className: "text-warning-foreground",
                      }
                    : isUnread
                      ? {
                          label: gt({ context: "thread status" })`Done`,
                          icon: "done" as const,
                          className: "text-success-foreground",
                        }
                      : null;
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
    : thread.modelSelection.model;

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
  const handleAcknowledgeWokeClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (props.wokeAt === null) return;
    onAcknowledgeWoke(threadRef, props.wokeAt);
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
  // The React Compiler caches render results on their inputs, so a clock read
  // here would stay frozen until `thread` changes and a queued-turn gate would
  // never reopen. The gate's clock is state, reset with the thread.
  const [snoozeGateClock, setSnoozeGateClock] = useState(() => ({
    thread,
    now: new Date().toISOString(),
  }));
  if (snoozeGateClock.thread !== thread) {
    // oxlint-disable-next-line react/purity -- Reseeds the snooze gate clock only in the render-phase adjustment that runs when the thread changes.
    setSnoozeGateClock({ thread, now: new Date().toISOString() });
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
    setSnoozeGateClock({ thread, now: new Date(snoozeGateOpensAt).toISOString() });
  }
  const showSnoozeButton =
    canTriageThread && props.snoozeSupported && canSnooze(thread, { now: snoozeGateNow });
  // Closing here, not just masking, keeps the menu from reopening when the button returns.
  if (snoozeMenuOpenRaw && !showSnoozeButton) setSnoozeMenuOpen(false);
  const snoozeMenuOpen = snoozeMenuOpenRaw && showSnoozeButton;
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
      ? "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70"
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
    // Vertical panning stays native (and cancels the row gestures);
    // horizontal movement goes to the swipe recognizer. No iOS hold callout.
    touchLayout && "touch-pan-y [-webkit-touch-callout:none]",
  );
  const sortable = props.sortable;
  const sortableListeners = touchGatedSortableListeners(sortable?.listeners, touchLayout);
  const sortableRootProps = sortable
    ? {
        ref: sortable.setNodeRef,
        style: {
          transform: CSS.Translate.toString(sortable.transform),
          transition: sortable.transition,
          // A zero-height boundary also makes dnd-kit scale the source to
          // zero. Only projected peers use scaleY as a visibility sentinel.
          visibility:
            !sortable.isDragging && sortable.transform?.scaleY === 0
              ? ("hidden" as const)
              : undefined,
        },
        ...sortableListeners,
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

  const accessibility = resolveSidebarRowAccessibility({
    title: thread.title,
    statusLabel: pendingSync ? gt`Pending` : (topStatus?.label ?? null),
    projectDisplayName: props.projectDisplayName,
    isActive: props.isActive,
  });

  // Threads bridged from Slack show the Slack mark in place of any channel prefix.
  const { isSlack, displayTitle } = resolveThreadDisplayTitle(thread.title, thread.id);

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
      className={variant === "card" ? undefined : "-mx-1"}
    />
  ) : (
    <span
      ref={isRegeneratingTitle ? observeVisibleAnimation : undefined}
      className={cn(
        "min-w-0 text-start text-sm transition-opacity motion-reduce:transition-none touch:text-base",
        sidebarRowItemFlexClassName({ id: "title", form: null, key: "title" }, titleStretches),
        shouldRecede ? "font-normal" : "font-medium",
        isRegeneratingTitle
          ? "relative truncate text-muted-foreground"
          : variant !== "slim"
            ? cn(
                titleWraps ? "line-clamp-2 break-words whitespace-normal" : "truncate",
                shouldRecede
                  ? "text-foreground/75 group-hover/sidebar-row:text-foreground group-focus-visible/sidebar-row:text-foreground"
                  : status === "failed" && !isUnread && !isWoke
                    ? "text-foreground/95"
                    : "text-foreground",
              )
            : cn(
                "truncate group-focus-within/sidebar-row:text-foreground group-hover/sidebar-row:text-foreground",
                shouldRecede
                  ? "text-secondary-label"
                  : props.isActive || isWoke || status === "input" || status === "request"
                    ? "text-foreground"
                    : isUnread
                      ? "text-muted-foreground"
                      : "text-secondary-label/70",
              ),
      )}
      dir={textDirection(thread.title)}
    >
      {isSlack ? (
        <SlackThreadBadge
          density={variant === "card" ? "card" : "slim"}
          isActive={props.isActive}
          isMuted={shouldRecede}
          className={
            shouldRecede
              ? "group-hover/sidebar-row:opacity-100 group-hover/sidebar-row:saturate-100"
              : undefined
          }
        />
      ) : null}
      {displayTitle}
      {isRegeneratingTitle ? (
        <ActivityShimmerOverlay className="truncate">{displayTitle}</ActivityShimmerOverlay>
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
  const opensPullRequestList =
    prBadgeShape !== null && (prBadgeShape.kind === "stack" || prBadgeShape.others > 0);
  const pullRequestUrl = pr?.url ?? currentLinkedPr?.url;
  // Touch layout: the PR badge is a passive status label (a tap lands on
  // the row anyway), and the PR opens from the hold menu instead.
  const touchPrPresentation = touchLayout
    ? resolveThreadPullRequestBadgePresentation({
        badge: prBadgeShape,
        number: pr?.number ?? currentLinkedPr?.number,
        url: pullRequestUrl,
        status: prStatus,
      })
    : null;
  const touchPrBadge =
    prBadge !== null && touchPrPresentation !== null ? (
      <span
        role="img"
        aria-label={touchPrPresentation.label}
        className={cn(
          "inline-flex shrink-0 items-center gap-1 text-xs tabular-nums touch:text-sm",
          touchPrPresentation.toneClassName,
        )}
      >
        <touchPrPresentation.Icon aria-hidden className="size-3 shrink-0 touch:size-3.5" />
        <span>{touchPrPresentation.text}</span>
      </span>
    ) : null;
  const wokeAt = props.wokeAt;
  const touchAcknowledgeWoke =
    isWoke && wokeAt !== null
      ? { acknowledgeWoke: { open: () => onAcknowledgeWoke(threadRef, wokeAt) } }
      : {};
  const contextMenuExtras: ThreadContextMenuExtras | undefined = !touchLayout
    ? undefined
    : opensPullRequestList
      ? {
          ...touchAcknowledgeWoke,
          openPullRequest: { label: "Open pull requests", open: openLinkedItems },
        }
      : pullRequestUrl === undefined
        ? touchAcknowledgeWoke
        : {
            ...touchAcknowledgeWoke,
            openPullRequest: {
              label: "Open pull request",
              open: () => handlePrClick(SYNTHETIC_PLAIN_CLICK),
            },
          };
  const handleContextMenu = (event: ReactMouseEvent) => {
    event.preventDefault();
    // Touch rows have no PR button, so a mouse right-click there offers
    // the PR too; desktop rows keep their menu unchanged.
    onContextMenu(
      threadRef,
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
      contextMenuExtras,
    );
  };

  // Touch gestures. Left snoozes wherever the hover clock would offer it
  // (same canSnooze gate, never on already-snoozed rows); right runs the
  // row's own lifecycle action, gated on the same capability as its button.
  const swipeLeftAction: ThreadRowSwipeAction | null =
    touchLayout && variantAction !== "unsnooze" && showSnoozeButton ? "snooze" : null;
  const swipeRightAction: ThreadRowSwipeAction | null = !touchLayout
    ? null
    : variantAction === "unsnooze"
      ? canOperateThread && props.snoozeSupported
        ? "unsnooze"
        : null
      : canOperateThread && props.settlementSupported
        ? variantAction
        : null;
  const handleSwipeCommit = (direction: SwipeDirection) => {
    if (direction === "left") {
      onRequestSnoozePicker?.(threadRef, thread.title);
      return;
    }
    if (variantAction === "unsnooze") onUnsnooze(threadRef);
    else if (variantAction === "unsettle") onUnsettle(threadRef);
    else onSettle(threadRef);
  };
  // The two recognizers cancel each other: a swipe that locks first
  // abandons the hold, and a hold that fires first ignores later drag.
  const longPress = useLongPress({
    enabled: touchLayout && !isRenaming,
    // Same menu as right-click, plus the PR the touch row no longer links.
    // Runs at event time, after `swipe` below exists.
    onLongPress: (position) => {
      swipe.cancel();
      onContextMenu(threadRef, position, "mouse", contextMenuExtras);
    },
  });
  const swipe = useSwipeAction({
    enabled: touchLayout && !isRenaming,
    allowLeft: swipeLeftAction !== null,
    allowRight: swipeRightAction !== null,
    onCommit: handleSwipeCommit,
    onSwipeStart: longPress.cancel,
  });
  const gestureHandlers = composePointerHandlers(swipe.handlers, longPress.handlers);
  const swipeRevealAction =
    swipe.offset < 0 ? swipeLeftAction : swipe.offset > 0 ? swipeRightAction : null;
  const swipeReveal =
    swipeRevealAction !== null ? (
      <SwipeReveal action={swipeRevealAction} offset={swipe.offset} armed={swipe.armed} />
    ) : null;
  const consumeSwipeClick = swipe.consumeSuppressedClick;
  const consumeLongPressClick = longPress.consumeSuppressedClick;
  const handleClick = (event: ReactMouseEvent) => {
    // Swipes and holds never navigate. Consume both: a press that
    // long-pressed and then swiped leaves two suppressions, and a stale one
    // must not eat the next real tap.
    const swiped = consumeSwipeClick();
    const longPressed = consumeLongPressClick();
    if (swiped || longPressed) {
      event.preventDefault();
      return;
    }
    onThreadClick(event, threadRef);
  };
  // Spread after the intent-prefetch handlers, so pointerdown runs both.
  const gesturePointerDown = gestureHandlers?.onPointerDown;
  const prefetchPointerDown = intentPrefetch.onPointerDown;
  const touchRowProps = touchLayout
    ? {
        ...gestureHandlers,
        onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
          prefetchPointerDown?.();
          gesturePointerDown?.(event);
        },
        style: {
          transform: swipe.offset === 0 ? undefined : `translateX(${swipe.offset}px)`,
          transition: swipe.dragging ? "none" : "transform 200ms ease-out",
        },
      }
    : {};
  const firstIssue = thread.issues?.[0];
  const issueCount = thread.issues?.length ?? 0;
  const issueState = useSidebarLinkedIssueState(
    thread.environmentId,
    leaseLiveStatus ? thread.issues : undefined,
  );
  const issueStatus = issueState === null ? null : issueStatePresentation(issueState);
  const issueLabel =
    issueCount === 1 && firstIssue
      ? issueStatus
        ? gt`Issue ${{ key: firstIssue.displayKey }}: ${{ title: firstIssue.title }}, ${{ state: issueStatus.label }}`
        : gt`Issue ${{ key: firstIssue.displayKey }}: ${{ title: firstIssue.title }}`
      : gt`${plural(
          { count: issueCount },
          {
            one: part`${{ count: issueCount }} linked issue`,
            other: part`${{ count: issueCount }} linked issues`,
          },
        )}`;
  const issueBadge = firstIssue ? (
    <ThreadLinkBadge
      control={
        <InlineButton
          aria-label={issueLabel}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            openLinkedItems();
          }}
        />
      }
      Icon={issueStatus?.Icon ?? IssueGlyph.issue}
      toneClassName={issueStatus?.toneClassName ?? "text-muted-foreground"}
      text={issueCount === 1 ? firstIssue.displayKey.replace(/^#/, "") : `+${issueCount}`}
      side="right"
    >
      <ThreadDetailsIssueRows
        links={(thread.issues ?? []).slice(0, LINKED_ITEMS_PREVIEW_LIMIT)}
        threadRef={threadRef}
        compact={false}
        mountScope="sidebar-tooltip"
        onOpen={() => {
          if (!props.isRouteThread) onThreadActivate(threadRef);
        }}
      />
      <LinkedItemsOverflow
        hidden={issueCount - LINKED_ITEMS_PREVIEW_LIMIT}
        onShowAll={openLinkedItems}
      />
    </ThreadLinkBadge>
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
    // Touch rows carry no inline buttons: unpin lives in the hold menu.
    props.pinningSupported && canOperateThread && !sortable?.isDragging && !touchLayout ? (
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
      className="size-4 shrink-0"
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
    // Touch: a passive label; dismiss lives in the hold menu.
    isWokeStatus && !touchLayout ? (
      <SharedTooltipTrigger
        holdPositionOnExit
        render={
          <button
            type="button"
            aria-label={gt`Dismiss Woke notification`}
            onClick={handleAcknowledgeWokeClick}
            className={cn(
              "inline-flex cursor-pointer items-center gap-1 rounded-sm font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              topStatus.className,
            )}
          >
            <AlarmClockIcon aria-hidden className="size-4 shrink-0" />
            <span role="status">{topStatus.label}</span>
          </button>
        }
        label={
          <>
            <T>Dismiss Woke notification</T>
          </>
        }
      />
    ) : (
      <span className={cn("inline-flex items-center gap-1 font-medium", topStatus.className)}>
        <TopStatusIcon icon={topStatus.icon} className="size-4" />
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
              "truncate font-normal text-secondary-label text-xs touch:text-sm",
              sidebarRowItemFlexClassName(token, titleStretches),
            )}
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
            <span className="min-w-0 truncate">{props.environmentLabel}</span>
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
        // Touch layout: a passive label; the pull request opens from the hold menu.
        return touchLayout ? touchPrBadge : prBadge;
      case "issues":
        return issueBadge;
      case "agents":
        return (
          <span aria-hidden className="pointer-events-none inline-flex shrink-0 items-center gap-1">
            {providerIcon}
          </span>
        );
      case "spacer":
        return <span className={sidebarRowItemFlexClassName(token, titleStretches)} />;
      case "time":
        return (
          // Inline, the status shrinks last rather than spilling, and its icon matches the line's text.
          <span className="min-w-0 shrink-[0.01] truncate text-secondary-label text-xs tabular-nums touch:text-sm [&_svg]:size-3.5">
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
  const inFolderVariant = variant === "folder" || variant === "folder-multiline";
  // Folder rows sit under their project and draw the title themselves: the title's line keeps its
  // other items, and every other line joins one line under it.
  const withoutFolderItems = (tokens: ReadonlyArray<SidebarRowToken>) =>
    tokens.filter(
      // Folder rows show the time in their own slot.
      (token) =>
        token.id !== "projectIcon" &&
        token.id !== "projectName" &&
        token.id !== "title" &&
        token.id !== "time",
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
                .flatMap((line) => withoutFolderItems(props.layout[line])),
            ),
          },
          titleLine: "middle",
          // The merged line keeps whenever any of the card's lines is kept.
          keepLines: props.layout.keepLines.length > 0 ? ["bottom"] : [],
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
        "mt-0.5 flex min-h-4 min-w-0 items-center gap-1.5 overflow-x-clip text-secondary-label text-xs touch:mt-1 touch:text-sm",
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
    }) + (touchLayout ? TOUCH_CARD_EXTRA_REM : 0)
  }rem`;
  const shows = (id: SidebarRowItemId) => !props.layout.hidden.some((token) => token.id === id);

  if (variant !== "card") {
    const multiline = variant === "folder-multiline";
    const inFolder = variant === "folder" || multiline;
    return (
      <li
        data-thread-item={threadKey}
        {...sortableRootProps}
        {...(fileDropHandlers ?? {})}
        className={cn(
          "list-none [content-visibility:auto] [contain-intrinsic-size:auto_--spacing(9)]",
          metaLine !== null && multiline && "[contain-intrinsic-size:auto_--spacing(13.5)]",
          // The swipe reveal sits behind the translated row, clipped to it.
          "touch:relative touch:overflow-hidden touch:rounded-md touch:[contain-intrinsic-size:auto_56px]",
          sortable?.isDragging && "relative z-20",
        )}
      >
        {swipeReveal}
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
              data-testid={inFolder ? "sidebar-row-folder" : "sidebar-row-slim"}
              aria-busy={isRegeneratingTitle || undefined}
              className={cn(
                rowSurfaceClassName,
                multiline
                  ? "flex flex-col justify-center px-2.5 py-1.5 touch:py-2.5"
                  : "flex h-9 items-center gap-2.5 px-2.5 touch:h-14 touch:gap-3",
                // Lines titles up with the folder name, past its chevron and icon.
                inFolder && "ps-9",
              )}
              onClick={handleClick}
              onPointerEnter={intentPrefetch.onPointerEnter}
              onPointerLeave={intentPrefetch.onPointerLeave}
              onPointerDown={intentPrefetch.onPointerDown}
              onDoubleClick={handleDoubleClick}
              onKeyDown={handleKeyDown}
              onContextMenu={handleContextMenu}
              {...touchRowProps}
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
                    "opacity-40 grayscale group-focus-within/sidebar-row:opacity-100 group-focus-within/sidebar-row:grayscale-0 group-hover/sidebar-row:opacity-100 group-hover/sidebar-row:grayscale-0",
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
            {draftIndicator}
            {title}
            {multiline ? titleLineItems : null}
            {pinIndicator}
            {hostPressureIcon}
            {multiline || !shows("terminals") ? null : terminalStatusIcon}
            {multiline || !shows("issues") ? null : issueBadge}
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
                  "relative ml-auto flex h-6 min-w-8 shrink-0 items-center justify-end",
                  props.sweepAction !== null && "hidden",
                  jumpHintLabel && JUMP_HINT_SLOT_CLASS_NAME,
                )}
              >
                <span
                  className={cn(
                    "inline-flex justify-end tabular-nums text-secondary-label transition-opacity",
                    // Touch rows have no hover actions to yield to.
                    !isWoke && !touchLayout && "group-any-hover/sidebar-row:opacity-0",
                    // Snooze and Settle are wider than the time, so they take its place instead of
                    // covering the title. Hidden, it must not take their clicks.
                    variantAction === "settle" &&
                      showSnoozeButton &&
                      !isWoke &&
                      !touchLayout &&
                      "group-any-hover/sidebar-row:pointer-events-none group-any-hover/sidebar-row:absolute group-any-hover/sidebar-row:right-0",
                    // The open menu takes the row's hover, so it holds the label where hover put it.
                    // A Woke label stays in the layout, or the buttons slide from under the pointer.
                    snoozeMenuOpen && !isWoke && "pointer-events-none absolute right-0 opacity-0",
                  )}
                >
                  {pendingSync ? (
                    <span className="text-xs">
                      <PendingSyncLabel />
                    </span>
                  ) : variantAction === "unsnooze" && props.snoozeWakeLabelText !== null ? (
                    <span className="inline-flex items-center gap-1 text-xs text-info-foreground tabular-nums touch:text-sm">
                      {/* The clock tells a wake time from an age at a glance. */}
                      <AlarmClockIcon aria-hidden className="size-3" />
                      {props.snoozeWakeLabelText}
                    </span>
                  ) : (inFolder ? isWokeStatus : isWoke) && touchLayout ? (
                    // Touch: a passive label; dismiss lives in the hold menu.
                    <span className="pointer-events-none inline-flex items-center gap-1 text-sm font-medium text-warning-foreground">
                      <AlarmClockIcon aria-hidden className="size-3" />
                      <span role="status">
                        <T context="thread status: woke from snooze">Woke</T>
                      </span>
                    </span>
                  ) : (inFolder ? isWokeStatus : isWoke) ? (
                    <SharedTooltipTrigger
                      holdPositionOnExit
                      render={
                        <button
                          type="button"
                          aria-label={gt`Dismiss Woke notification`}
                          onClick={handleAcknowledgeWokeClick}
                          className="inline-flex cursor-pointer items-center gap-1 rounded-sm text-xs font-medium text-warning-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        >
                          <AlarmClockIcon aria-hidden className="size-3" />
                          <span role="status">
                            <T context="thread status: woke from snooze">Woke</T>
                          </span>
                        </button>
                      }
                      label={
                        <>
                          <T>Dismiss Woke notification</T>
                        </>
                      }
                    />
                  ) : inFolder && topStatus ? (
                    // Folder rows have no status line, so the status takes the time slot.
                    <span
                      className={cn(
                        "inline-flex items-center gap-1 text-xs font-medium touch:text-sm",
                        topStatus.className,
                      )}
                    >
                      <TopStatusIcon icon={topStatus.icon} className="size-3" />
                      {topStatus.label}
                    </span>
                  ) : (
                    <span className="text-xs touch:text-sm">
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
                {/* Touch rows swipe instead: no inline lifecycle buttons. */}
                {touchLayout ? null : variantAction === "unsnooze" ? (
                  !props.snoozeSupported ? null : (
                    <button
                      type="button"
                      aria-label={gt`Wake thread now`}
                      onClick={handleUnsnoozeClick}
                      onPointerDown={handleActionPointerDown}
                      className={cn(
                        "pointer-events-none absolute inset-y-0 right-0 -mr-1 inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:opacity-100",
                        isWoke && "group-any-hover/sidebar-row:static",
                      )}
                    >
                      <AlarmClockOffIcon className="mb-px size-3" />
                    </button>
                  )
                ) : !props.settlementSupported &&
                  (variantAction === "unsettle" || !showSnoozeButton) ? null : variantAction ===
                  "unsettle" ? (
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
                          isWoke && "group-any-hover/sidebar-row:static",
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
                      (isWoke || showSnoozeButton) && "group-any-hover/sidebar-row:static",
                      showSnoozeButton && "has-[:focus-visible]:static",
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
      </li>
    );
  }

  const cardRow = (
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
          {...touchRowProps}
        />
      }
    >
      {/* Set through a class, not an inline height: without app CSS (browser tests), the
            unstyled contents would overflow a fixed height onto the next card. */}
      <div
        className={cn(
          "relative z-10 px-(--sidebar-row-content-inset) py-(--sidebar-content-inset) touch:px-3",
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
                "group/sidebar-status-slot relative ml-auto flex h-5 shrink-0 items-stretch justify-end text-xs touch:text-sm",
                // Room for the time or status only when the slot shows one.
                statusInSlot && "min-w-8",
                props.sweepAction !== null && "hidden",
                jumpHintLabel && JUMP_HINT_SLOT_CLASS_NAME,
              )}
            >
              <span
                className={cn(
                  isWokeStatus && statusInSlot && !pendingSync && !touchLayout
                    ? "pointer-events-auto"
                    : touchLayout
                      ? // Touch rows have no hover actions to yield to.
                        "pointer-events-none"
                      : cn(
                          "pointer-events-none group-has-[:focus-visible]/sidebar-status-slot:absolute group-has-[:focus-visible]/sidebar-status-slot:right-0 group-has-[:focus-visible]/sidebar-status-slot:opacity-0 group-any-hover/sidebar-row:absolute group-any-hover/sidebar-row:right-0 group-any-hover/sidebar-row:opacity-0",
                          // The open menu takes the row's hover, so it holds the label where hover
                          // put it. A Woke label stays in the layout, or the buttons slide from
                          // under the pointer.
                          snoozeMenuOpen && "absolute right-0 opacity-0",
                        ),
                  "flex items-center self-center justify-self-end tabular-nums text-secondary-label",
                  touchLayout && snoozeMenuOpen && "absolute right-0 opacity-0",
                )}
              >
                {statusInSlot && statusNode !== null ? (
                  statusNode
                ) : timeInStatusSlot ? (
                  <RelativeTimeLabel timestamp={resolveThreadActivityTimestamp(thread)} />
                ) : null}
              </span>
              {!touchLayout && (props.settlementSupported || showSnoozeButton || hasUnsentDraft) ? (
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
                          className="-mr-1 inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:text-foreground"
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
      </div>
    </ThreadHoverCardTrigger>
  );

  return (
    <li
      data-thread-item={threadKey}
      {...sortableRootProps}
      {...(fileDropHandlers ?? {})}
      // The hints are the rendered heights inside py-0.5. Revealing the open thread measures rows
      // that have not rendered yet, so a hint off by a pixel lands it a pixel short per row above.
      className={cn(
        "list-none py-0.5 [content-visibility:auto]",
        sortable?.isDragging && "relative z-20",
      )}
      style={{ ...sortableRootProps.style, containIntrinsicSize: `auto ${cardHeight}` }}
    >
      {touchLayout ? (
        // Inner wrapper so the swipe reveal spans the card, not the li's padding.
        <div className="relative overflow-hidden rounded-md">
          {swipeReveal}
          {cardRow}
        </div>
      ) : (
        cardRow
      )}
    </li>
  );
});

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
  const { isSlack, displayTitle } = resolveThreadDisplayTitle(thread.title, thread.id);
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
              "group/sidebar-row group/v2-row flex min-h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-1 text-left text-sm outline-none touch:min-h-14 touch:gap-3 touch:py-2 touch:text-base",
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
              {isSlack ? (
                <SlackThreadBadge density="slim" isActive={props.isRouteActive} isMuted={false} />
              ) : null}
              {displayTitle}
              {isRegeneratingTitle ? (
                <ActivityShimmerOverlay className="truncate">{displayTitle}</ActivityShimmerOverlay>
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
            <span className="min-w-8 shrink-0 text-right text-xs text-muted-foreground/55 tabular-nums touch:text-sm">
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
