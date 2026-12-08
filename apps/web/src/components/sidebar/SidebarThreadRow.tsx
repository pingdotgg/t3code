import { formatModelSlugName } from "@t3tools/shared/model";
import { useSharedThreadPullRequestBadge } from "~/state/pullRequests";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { asLaunchingThread } from "@t3tools/client-runtime/state/thread-inbox";
import { ThreadHoverCard, ThreadHoverCardTrigger } from "../ThreadHoverCard";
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
import { msg, T, useGT, useMessages, Var, plural, part, n, type Msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

import { useRightPanelStore } from "../../rightPanelStore";
import { beginLayoutContentDrag } from "../../layout/layoutDrag";
import { readThreadPullRequestSurface } from "../../lib/openPullRequestLink";
import { useUiStateStore } from "../../uiStateStore";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { useNowMinute } from "../../hooks/useNowMinute";
import { vcsEnvironment, vcsBranchRevalidation } from "../../state/vcs";
import { useSidebarLinkedIssueState } from "../../state/issues";
import { useEnvironmentQuery } from "../../state/query";
import { threadEnvironment } from "../../state/threads";
import { readEnvironmentScope } from "../../state/session";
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
  resolveSidebarV2TopStatus,
  type SidebarV2TopStatusKind,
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
  ThreadPullRequestMiniListItem,
  ThreadPullRequestsMiniList,
  ThreadWorktreeIndicator,
  prStatusIndicator,
  terminalStatusFromRunningIds,
  type PrStatusIndicator,
  type TerminalStatusIndicator,
  useLinkedThreadPullRequestWithSupport,
  ThreadSearchPullRequestNumber,
} from "../ThreadStatusIndicators";
import { pickSnoozePreset, resolveSnoozePresets, type SnoozePreset } from "../Sidebar.snooze";
import { useThreadShell } from "../../state/entities";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { ThreadSearchMatchExcerpt } from "../ThreadSearchMatch";
import { makeWorkspaceFileDropHandlers } from "../chat/workspaceFileDrop";
import { preloadThreadPullRequestsPanel } from "../chat/rightPanelSurfacePreload";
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
  type SidebarRowToken,
  type SidebarRowVisibleLine,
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
        one: part`${{ count }} process running`,
        other: part`${{ count }} processes running`,
      },
    )}`,
  );
}

// Main's status glyphs and plain labels also serve the redesign's extra shelves.
const SIDEBAR_STATUSES: Record<
  SidebarV2TopStatusKind,
  {
    readonly label: string | Msg;
    readonly Icon: typeof CircleDashedIcon;
    readonly className: string;
  }
> = {
  connecting: {
    label: msg("Connecting"),
    Icon: UnplugIcon,
    className: "text-muted-foreground",
  },
  reconnecting: {
    label: msg("Reconnecting"),
    Icon: UnplugIcon,
    className: "text-muted-foreground",
  },
  offline: {
    label: msg("Offline"),
    Icon: UnplugIcon,
    className: "text-muted-foreground",
  },
  working: {
    label: msg({ context: "thread status" })`Working`,
    Icon: CircleDashedIcon,
    className: "text-info-foreground",
  },
  preparing: {
    label: msg("Setting up"),
    Icon: CircleDashedIcon,
    className: "text-info-foreground",
  },
  waiting: {
    label: msg({ context: "thread status" })`Waiting`,
    Icon: CircleDotDashedIcon,
    className: "text-muted-foreground",
  },
  approval: {
    label: msg({ context: "thread status: needs approval" })`Approval`,
    Icon: ShieldQuestionIcon,
    className: "text-warning-foreground",
  },
  input: {
    label: msg({ context: "thread status: needs user input" })`Input`,
    Icon: MessageCircleQuestionIcon,
    className: "text-(--sidebar-status-input)",
  },
  request: {
    label: msg({ context: "thread status: guest request" })`Request`,
    Icon: UserRoundIcon,
    className: "text-guest-foreground",
  },
  limited: {
    label: msg({ context: "thread status: usage limited" })`Limited`,
    Icon: CircleAlertIcon,
    className: "text-warning-foreground",
  },
  failed: {
    label: msg({ context: "thread status" })`Failed`,
    Icon: CircleAlertIcon,
    className: "text-error-foreground",
  },
  woke: {
    label: msg({ context: "thread status: woke from snooze" })`Woke`,
    Icon: AlarmClockIcon,
    className: "text-warning-foreground",
  },
  done: {
    label: msg({ context: "thread status" })`Done`,
    Icon: CircleCheckIcon,
    className: "text-success-foreground",
  },
};

function SidebarWokeLabel(props: { onDismiss: (event: ReactMouseEvent) => void }) {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      holdPositionOnExit
      render={<InlineButton aria-label={gt`Dismiss Woke notification`} onClick={props.onDismiss} />}
      label={<T>Dismiss Woke notification</T>}
    >
      <AlarmClockIcon aria-hidden className="size-4 shrink-0 text-warning-foreground" />
      <span role="status" className="text-warning-foreground">
        <T context="thread status: woke from snooze">Woke</T>
      </span>
    </SharedTooltipTrigger>
  );
}

function SidebarStatusLabel(props: {
  environmentId: EnvironmentId;
  kind: SidebarV2TopStatusKind;
  label?: string | null;
  workingStartedAt: string | null;
  compact?: boolean;
  iconOnly?: boolean;
}) {
  const messages = useMessages();
  const status = SIDEBAR_STATUSES[props.kind];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 text-meta leading-4 font-medium",
        status.className,
      )}
    >
      <status.Icon aria-hidden className={props.compact ? "size-3 shrink-0" : "size-4 shrink-0"} />
      {props.iconOnly ? null : (props.label ?? messages(status.label))}
      {!props.compact &&
      !props.iconOnly &&
      (props.kind === "working" || props.kind === "preparing" || props.kind === "waiting") ? (
        <span aria-hidden>
          <WorkingDuration environmentId={props.environmentId} startedAt={props.workingStartedAt} />
        </span>
      ) : null}
    </span>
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
      iconClassName="size-3 opacity-60"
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
            // out of it, in spacing units so the cut follows the interface font size.
            className="-mr-1.5 [mask-image:radial-gradient(circle_at_calc(var(--spacing)*3)_50%,transparent_calc(var(--spacing)*2),black_calc(var(--spacing)*2.125))]"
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
  pullRequest,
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
  // The branch or legacy PR, listed when the environment has no multi-link support.
  pullRequest: { number: number; url: string; status: PrStatusIndicator | null } | null;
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
            <div className="border-t border-border/60 pt-2 pl-0.5 text-meta text-muted-foreground">
              <ThreadPullRequestsMiniList
                environmentId={thread.environmentId}
                projectId={thread.projectId}
                pullRequests={thread.pullRequests}
              />
            </div>
          ) : !supportsMultiplePullRequests && pullRequest !== null ? (
            <div className="border-t border-border/60 pt-2 pl-0.5 text-meta text-muted-foreground">
              <ul className="flex flex-col gap-1.5">
                <ThreadPullRequestMiniListItem
                  number={pullRequest.number}
                  url={pullRequest.url}
                  title={pullRequest.status?.tooltipTitle ?? `#${pullRequest.number}`}
                  presentation={
                    pullRequest.status === null
                      ? null
                      : {
                          Icon: pullRequest.status.Icon,
                          toneClassName: pullRequest.status.colorClass,
                        }
                  }
                />
              </ul>
            </div>
          ) : null
        }
      >
        {/* Where the thread lives (project, machine) reads a tier above its details. */}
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
              iconClassName="size-3 shrink-0"
            />
            <div className="min-w-0 text-muted-foreground">
              <div className="truncate">{modelLabel}</div>
              {showInstanceBadge && providerEntry ? (
                <div className="truncate">{providerEntry.displayName}</div>
              ) : null}
            </div>
          </div>
        ) : null}
        {previousProviderNames.length > 0 ? (
          <div className="flex min-w-0 items-center gap-2">
            <ArrowRightLeftIcon className="size-3 shrink-0 stroke-muted-foreground" />
            <div className="min-w-0 truncate text-muted-foreground">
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
            <div className="min-w-0 truncate text-muted-foreground">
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
  /** Fills the row's action slot instead of sitting as a 20px icon button. */
  fillSlot?: boolean;
}) {
  const { open, onOpenChange, onSnooze, timestampFormat, environmentId } = props;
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
                className={cn(
                  "inline-flex shrink-0 cursor-pointer items-center justify-center rounded-badge bg-transparent text-muted-foreground outline-none transition-colors hover:surface-ghost-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  props.fillSlot ? "w-5 self-stretch" : "size-5",
                )}
              />
            }
          />
        }
        label={<T>Snooze thread</T>}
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

export const draftPenClassName = "size-3 shrink-0 text-warning-foreground";
// The card's secondary text, wherever the row layout places an item.
export const SIDEBAR_CARD_TEXT_CLASS_NAME = "font-normal text-secondary-label text-meta";
const SIDEBAR_CARD_META_LINE_CLASS_NAME = `mt-0.5 flex min-w-0 items-center gap-1.5 ${SIDEBAR_CARD_TEXT_CLASS_NAME}`;

const SIDEBAR_CARD_LINES = ["top", "middle", "bottom"] as const;

interface SidebarCardShape {
  readonly titleLine: SidebarRowVisibleLine;
  readonly titleStretches: boolean;
  readonly titleWraps: boolean;
  readonly titleGrows: boolean;
}

/** How a layout places and sizes the title; thread cards and the draft card share it. */
export function sidebarCardShape(layout: SidebarRowLayout, isCard: boolean): SidebarCardShape {
  const titleLine =
    SIDEBAR_CARD_LINES.find((line) => layout[line].some((token) => token.id === "title")) ??
    "middle";
  // A spacer on the title's line takes the free space, so the title keeps its natural width.
  const titleStretches =
    !isCard ||
    !SIDEBAR_CARD_LINES.some(
      (line) =>
        layout[line].some((token) => token.id === "title") &&
        layout[line].some((token) => token.id === "spacer"),
    );
  // Cards can let a long title wrap onto a second line; slim and folder rows stay one line.
  const titleWraps =
    isCard &&
    SIDEBAR_CARD_LINES.some((line) =>
      layout[line].some((token) => token.id === "title" && token.form === "wrap"),
    );
  // Under Fit, a wrapped title takes a second line only when it needs one. Same height reserves it,
  // and so does the top line, where hover controls narrow the title and would make it rewrap.
  const titleGrows = titleWraps && titleLine !== "top" && layout.keepLines.length === 0;
  return { titleLine, titleStretches, titleWraps, titleGrows };
}

/**
 * Matches the rendered height so content-visibility reserves the right space before a card paints.
 * A growing title is hinted at one line: a card that has not painted yet can be one line short.
 * In rem, so the card grows with the interface font size like its contents do.
 */
export function sidebarCardHeight(
  shape: SidebarCardShape,
  lines: Readonly<Record<SidebarRowVisibleLine, ReadonlyArray<SidebarRowToken> | null>>,
) {
  return `${sidebarCardHeightRem({
    middleFolds: lines.middle === null,
    bottomFolds: lines.bottom === null,
    titleLine: shape.titleLine,
    reservesWrappedTitle: shape.titleWraps && !shape.titleGrows,
  })}rem`;
}

/** Set through a class, not an inline height: without app CSS (browser tests), the unstyled
 * contents would overflow a fixed height onto the next card. */
export function sidebarCardBodyClassName(shape: SidebarCardShape) {
  return cn(
    "relative z-10 px-(--sidebar-row-content-inset) py-(--sidebar-content-inset)",
    shape.titleGrows ? "min-h-(--sidebar-card-height)" : "h-(--sidebar-card-height)",
  );
}

export function sidebarCardLineClassName(
  line: SidebarRowVisibleLine,
  shape: SidebarCardShape,
  inFolder = false,
) {
  const { titleLine, titleWraps, titleGrows } = shape;
  if (line === "top") {
    return cn(
      "flex min-w-0 gap-1.5",
      titleWraps && titleLine === "top" ? "h-10 items-start" : "h-5 items-center",
    );
  }
  if (line === "middle") {
    return cn(
      "mt-1 flex min-w-0 gap-1.5 overflow-hidden",
      LINE_BADGE_ROOM_CLASS_NAME,
      titleWraps && titleLine === "middle"
        ? titleGrows
          ? "min-h-5 items-start"
          : "h-10 items-start"
        : "h-5 items-center",
    );
  }
  return cn(
    // A kept line holds its height with nothing on it. A folder row's height follows its lines,
    // so its line holds the text's own line height (15.96px), not a rounded 16px.
    SIDEBAR_CARD_META_LINE_CLASS_NAME,
    inFolder ? "min-h-lh" : "min-h-4",
    // Clipped across only: the line can be shorter than the badge's reach below the icon.
    "overflow-x-clip",
    LINE_BADGE_ROOM_CLASS_NAME,
    titleLine === "bottom" &&
      !inFolder &&
      (titleWraps ? (titleGrows ? "min-h-5 items-start" : "h-10 items-start") : "h-5"),
    // A growing card sizes by its lines, so the redesign's 20px terminal button must not
    // stretch this 16px line.
    titleGrows && titleLine !== "bottom" && "h-4",
  );
}

export function sidebarCardLineItems(
  tokens: ReadonlyArray<SidebarRowToken>,
  nodeFor: (token: SidebarRowToken) => ReactNode,
) {
  return tokens
    .map((token) => ({ token, node: nodeFor(token) }))
    .filter((item) => item.node !== null)
    .map((item) => <Fragment key={item.token.key}>{item.node}</Fragment>);
}

export function sidebarEnvironmentNodes(
  environmentLabel: string | null,
  environmentMachine: EnvironmentMachineKind,
) {
  const environmentIcon = (
    <EnvironmentMachineIcon
      aria-hidden
      kind={environmentMachine}
      className="size-3.5 shrink-0 text-icon-muted"
    />
  );
  const compactEnvironment =
    environmentLabel === null ? null : (
      <SharedTooltipTrigger
        render={
          <span
            role="img"
            aria-label={environmentLabel}
            className="inline-flex shrink-0 items-center"
          />
        }
        side="top"
        label={environmentLabel}
      >
        {environmentIcon}
      </SharedTooltipTrigger>
    );
  return { environmentIcon, compactEnvironment };
}

/** The items a draft card shows like a thread card does; null for the ones it has no value for. */
export function sidebarCardSharedItem(
  token: SidebarRowToken,
  items: {
    readonly projectFavicon: ReactNode;
    readonly projectDisplayName: string | null;
    readonly environmentLabel: string | null;
    readonly environmentIcon: ReactNode;
    readonly compactEnvironment: ReactNode;
  },
  titleStretches: boolean,
): ReactNode {
  switch (token.id) {
    case "projectIcon":
      return items.projectFavicon;
    case "projectName":
      return items.projectDisplayName ? (
        <span
          className={cn(
            "truncate",
            SIDEBAR_CARD_TEXT_CLASS_NAME,
            sidebarRowItemFlexClassName(token, titleStretches),
          )}
        >
          {items.projectDisplayName}
        </span>
      ) : null;
    case "environment":
      if (items.environmentLabel === null) return null;
      return token.form === "compact" ? (
        items.compactEnvironment
      ) : (
        <span
          className={cn(
            "flex items-center gap-1.5",
            SIDEBAR_CARD_TEXT_CLASS_NAME,
            sidebarRowItemFlexClassName(token, titleStretches),
          )}
        >
          {items.environmentIcon}
          <span className="min-w-0 truncate">{items.environmentLabel}</span>
        </span>
      );
    case "spacer":
      return <span className={sidebarRowItemFlexClassName(token, titleStretches)} />;
    default:
      return null;
  }
}

/** A card's height in rem, from the lines it shows; summed in px at the 16px default. */
function sidebarCardHeightRem(input: {
  middleFolds: boolean;
  bottomFolds: boolean;
  titleLine: SidebarRowVisibleLine;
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
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: sortableId,
    disabled:
      sortableDisabled || !rowProps.canOperateThread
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

type SidebarThreadRowProps = {
  thread: SidebarThreadSummary;
  // "folder" is a one-line row inside a boring sidebar project folder;
  // "folder-multiline" adds the card's top and bottom line items under it.
  // "outline" is a row under a thread group. Its layout holds only what differs in the group.
  variant: "card" | "slim" | "folder" | "folder-multiline" | "outline";
  /** Outline rows: the group names its model when members use different ones. */
  showsModelName?: boolean | undefined;
  /** Outline rows: the last row ends the group's connector line. */
  lastInGroup?: boolean | undefined;
  /** The heading of this row's group is being dragged, and the row moves with it. */
  followsGroupDrag?: boolean | undefined;
  /** While this row is dragged: whether the drop puts it in a group. Null when it is not dragged. */
  dragInGroup?: boolean | null | undefined;
  /** Outline rows: the open thread is in this group. */
  activeGroup?: boolean | undefined;
  layout: SidebarRowLayout;
  navigationParent?: string | undefined;
  variantAction: SidebarSweepAction;
  settlementSupported: boolean;
  snoozeSupported: boolean;
  pinningSupported: boolean;
  supportsMultiplePullRequests: boolean;
  canOperateThread: boolean;
  canTriageThread: boolean;
  isPinned: boolean;
  sortable?: SortableThreadRowBag | undefined;
  dropVerb: SidebarDropVerb | null;
  dragOverPinned: boolean;
  sweepAction: SidebarSweepAction | null;
  // Relative wake time ("30m", "2h", "3d") for rows in the snoozed shelf.
  snoozeWakeLabelText: string | null;
  wokeAt: string | null;
  isActive: boolean;
  // Set on the active row only; scrolls it into view when a reveal is owed.
  revealRef?: ((row: HTMLElement, threadKey: string) => (() => void) | undefined) | undefined;
  // Unlike isActive, never true for the ancestor standing in for an open
  // subagent: drafts and PR clicks care about which composer is on screen.
  isRouteThread: boolean;
  isOnScreen: boolean;
  // Read at click time; a prop would re-render every row on entering or leaving a thread route.
  readOpensPullRequestsInRightPanel: () => boolean;
  onOpenPrLink: (
    event: ReactMouseEvent<HTMLElement>,
    prUrl: string,
    targetThreadRef?: ScopedThreadRef,
  ) => boolean;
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
  onThreadActivate: (threadRef: ScopedThreadRef) => void | Promise<unknown>;
  onThreadOpen: (threadRef: ScopedThreadRef) => void;
  onThreadDoubleClick: (threadRef: ScopedThreadRef, title: string) => void;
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
  /** A sample row's running terminals, which no terminal session backs. */
  previewTerminalIds?: ReadonlyArray<string> | undefined;
  /** The layout editor finds each card item by a `display: contents` span carrying its key. */
  itemMarks?: boolean | undefined;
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
        "min-w-0 flex-1 rounded-control bg-transparent px-1 text-body leading-5 font-medium text-strong-foreground outline-none",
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
    onSettle,
    onActionSweepStart,
    onSnooze,
    onStartRename,
    onThreadActivate,
    onThreadClick,
    onThreadDoubleClick,
    onThreadOpen,
    onUnsettle,
    onUnsnooze,
    onUnpin,
    onOpenPrLink: openPrLink,
    readOpensPullRequestsInRightPanel,
    renamingTitle,
    supportsMultiplePullRequests,
    canOperateThread,
    canTriageThread,
    thread,
    variant,
    variantAction,
  } = props;
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const threadKey = scopedThreadKey(threadRef);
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
  const liveTerminalIds = useThreadRunningTerminalIds({
    environmentId: thread.environmentId,
    threadId: thread.id,
  });
  const runningTerminalIds = (props.preview && props.previewTerminalIds) || liveTerminalIds;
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
    supportsMultiplePullRequests,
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
    isActive: props.isActive || props.isOnScreen,
    isSelected,
  });
  const prBadgeShape = useSharedThreadPullRequestBadge(
    thread.environmentId,
    thread.projectId,
    supportsMultiplePullRequests ? thread.pullRequests : undefined,
  );
  const isPrMerged =
    prBadgeShape !== null ? prBadgeShape.state === "merged" : pr?.state === "merged";
  const topStatus = resolveSidebarV2TopStatus({
    status,
    isUnread,
    isWoke,
  });
  const topStatusLabel =
    topStatus === "working" && thread.goal?.status === "active"
      ? gt({ context: "thread status: working on a goal" })`Goal`
      : topStatus === "waiting" &&
          thread.runtime?.status === "running" &&
          thread.blockedOnThreadWait === true
        ? gt({ context: "thread status" })`Waiting`
        : topStatus
          ? messages(SIDEBAR_STATUSES[topStatus].label)
          : null;
  const isWokeStatus = topStatus === "woke";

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
      pullRequest={pr === null ? null : { number: pr.number, url: pr.url, status: prStatus }}
    />
  );

  const threadPrefetch = useThreadIntentPrefetch(threadRef);
  // A preview's sample thread does not exist on the server, so hovering it fetches nothing.
  const intentPrefetch = props.preview ? NO_INTENT_PREFETCH : threadPrefetch;
  const handleClick = (event: ReactMouseEvent) => {
    onThreadClick(event, threadRef);
  };
  const handleAuxClick = (event: ReactMouseEvent) => {
    if (event.button === 1) onThreadClick(event, threadRef);
  };
  // Keep the browser's middle-click autoscroll from starting.
  const handleMouseDown = (event: ReactMouseEvent) => {
    if (event.button === 1) event.preventDefault();
  };
  const handleAcknowledgeWokeClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (props.wokeAt === null) return;
    onAcknowledgeWoke(threadRef, props.wokeAt);
  };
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
    onThreadOpen(threadRef);
  };
  const handleDoubleClick = (event: ReactMouseEvent) => {
    if (isRenaming || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if ((event.target as HTMLElement).closest("button, a, input")) return;
    event.preventDefault();
    onThreadDoubleClick(threadRef, thread.title);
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
    isRenaming
      ? "bg-transparent sidebar-rename-ring ring-inset ring-ring"
      : props.isActive
        ? "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70 dark:ring-1 dark:ring-inset dark:ring-sidebar-contrast-rim"
        : isSelected || props.sweepAction !== null
          ? "surface-sidebar-row-selected text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70"
          : hasUnsentDraft
            ? "bg-transparent text-sidebar-foreground hover:bg-sidebar-row-hover"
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

  const accessibility = resolveSidebarRowAccessibility({
    title: thread.title,
    statusLabel: pendingSync ? gt`Pending` : topStatusLabel,
    projectDisplayName: props.projectDisplayName,
    isActive: props.isActive,
  });

  const cardShape = sidebarCardShape(props.layout, variant === "card");
  const { titleLine, titleStretches, titleWraps } = cardShape;
  const title =
    isRenaming && canOperateThread ? (
      <ThreadRenameInput
        title={renamingTitle}
        onTitleChange={onRenameTitleChange}
        onCommit={() => onCommitRename(threadRef, renamingTitle)}
        onCancel={onCancelRename}
        // The field draws no frame (the row's focus ring is outside it), so a card line clipping its
        // left padding hides nothing and the text stays where the resting title was.
        className="-ms-1"
      />
    ) : (
      <span
        ref={isRegeneratingTitle ? observeVisibleAnimation : undefined}
        className={cn(
          "min-w-0 text-start text-body leading-5 transition-opacity motion-reduce:transition-none",
          sidebarRowItemFlexClassName({ id: "title", form: null, key: "title" }, titleStretches),
          shouldRecede ? "font-normal" : "font-medium",
          isRegeneratingTitle
            ? "relative truncate text-muted-foreground"
            : variant !== "slim"
              ? cn(
                  titleWraps ? "line-clamp-2 break-words whitespace-normal" : "truncate",
                  shouldRecede
                    ? "text-(--sidebar-thread-title-foreground)/75 group-hover/sidebar-row:text-(--sidebar-thread-title-foreground) group-focus-visible/sidebar-row:text-(--sidebar-thread-title-foreground)"
                    : status === "failed" && !isUnread && !isWoke
                      ? "text-(--sidebar-thread-title-foreground)/95"
                      : "text-(--sidebar-thread-title-foreground)",
                )
              : cn(
                  "truncate group-focus-within/sidebar-row:text-(--sidebar-thread-title-foreground) group-hover/sidebar-row:text-(--sidebar-thread-title-foreground)",
                  shouldRecede
                    ? "text-secondary-label"
                    : props.isActive || isWoke || status === "input" || status === "request"
                      ? "text-(--sidebar-thread-title-foreground)"
                      : isUnread
                        ? "text-muted-foreground"
                        : "text-secondary-label/70",
                ),
        )}
        dir={textDirection(thread.title)}
      >
        {thread.title}
        {isRegeneratingTitle ? (
          <ActivityShimmerOverlay className="truncate">{thread.title}</ActivityShimmerOverlay>
        ) : null}
      </span>
    );

  const whenThreadShown = (open: () => void) => {
    if (props.isRouteThread) return open();
    // Once the thread is shown, so the panel lands beside its chat and stays in front.
    void Promise.resolve(onThreadActivate(threadRef)).then(open, () => undefined);
  };
  const openLinkedItems = () =>
    whenThreadShown(() => useRightPanelStore.getState().open(threadRef, "pull-requests"));
  const handlePrLinkPress = (event: ReactPointerEvent<HTMLElement>, url: string) => {
    const surface = readThreadPullRequestSurface(threadRef, url);
    if (surface) beginLayoutContentDrag(event, { kind: "surface", threadRef, surface });
  };
  const handlePrPress = (event: ReactPointerEvent<HTMLElement>, opensList: boolean) => {
    const url = pr?.url ?? currentLinkedPr?.url;
    const surface = opensList
      ? ({ id: "pull-requests", kind: "pull-requests" } as const)
      : url
        ? readThreadPullRequestSurface(threadRef, url)
        : null;
    if (surface) beginLayoutContentDrag(event, { kind: "surface", threadRef, surface });
  };
  const prBadge =
    prBadgeShape?.kind === "stack" || pr || currentLinkedPr ? (
      <ThreadPullRequestBadgeControl
        render={
          <InlineButton
            data-settled-pr={
              variantAction === "unsettle" ? (isPrMerged ? "merged" : "other") : undefined
            }
          />
        }
        appearance="number"
        badge={prBadgeShape}
        environmentId={thread.environmentId}
        projectId={thread.projectId}
        pullRequests={thread.pullRequests}
        number={pr?.number ?? currentLinkedPr?.number}
        url={pr?.url ?? currentLinkedPr?.url}
        status={prStatus}
        onOpenList={openLinkedItems}
        onOpenPullRequest={handlePrClick}
        onPress={handlePrPress}
        onPressPullRequest={handlePrLinkPress}
        side="right"
      />
    ) : null;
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
          tone="muted"
          // Starts from the old capped width (icon and 4rem of key) and grows only into room the
          // line's text (grow-[100]) leaves over, so a long key never squeezes a label.
          className="min-w-0 max-w-max shrink basis-[4.875rem] grow"
          aria-label={issueLabel}
          onPointerEnter={preloadThreadPullRequestsPanel}
          onFocus={preloadThreadPullRequestsPanel}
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
      appearance="number"
      textClassName="text-secondary-label"
      capText={false}
      side="right"
    >
      <ThreadDetailsIssueRows
        links={(thread.issues ?? []).slice(0, LINKED_ITEMS_PREVIEW_LIMIT)}
        threadRef={threadRef}
        variant="mini"
        mountScope="sidebar-tooltip"
        openWith={whenThreadShown}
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
    props.pinningSupported && canOperateThread && !sortable?.isDragging ? (
      <SharedTooltipTrigger
        render={
          <button
            type="button"
            aria-label={gt`Unpin thread`}
            onClick={handleUnpinClick}
            className="group/unpin inline-flex cursor-pointer items-center rounded-sm text-dim-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
        label={<T>Unpin thread</T>}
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
      <PinIcon aria-label={gt`Pinned`} role="img" className="size-3 shrink-0 text-dim-foreground" />
    )
  ) : null;

  const hostPressureIcon = (
    <SidebarThreadHostPressureIcon environmentId={thread.environmentId} threadId={thread.id} />
  );

  const outline = variant === "outline";
  const multiline = variant === "folder-multiline" || outline;
  const inFolder = variant === "folder" || multiline;
  // Components are created here rather than in itemNode, where the compiler cannot cache them:
  // a fresh element would re-render each one whenever the row does.
  const { environmentIcon, compactEnvironment } = sidebarEnvironmentNodes(
    props.environmentLabel,
    props.environmentMachine,
  );
  const projectFavicon = props.project ? (
    <ProjectFavicon
      project={props.project}
      fallbackProjects={projectIconFallbacks}
      className="size-4 shrink-0"
    />
  ) : null;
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
            className={cn("inline-flex shrink-0 items-center gap-1", SIDEBAR_CARD_TEXT_CLASS_NAME)}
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
  ) : topStatus === null ? null : isWokeStatus ? (
    <SidebarWokeLabel onDismiss={handleAcknowledgeWokeClick} />
  ) : (
    <SidebarStatusLabel
      environmentId={thread.environmentId}
      kind={topStatus}
      label={topStatusLabel}
      workingStartedAt={
        topStatus === "working" || topStatus === "preparing"
          ? resolveWorkingStartedAt(thread)
          : topStatus === "waiting"
            ? (thread.latestRun?.completedAt ?? null)
            : null
      }
    />
  );
  const itemNode = (token: SidebarRowToken): ReactNode => {
    switch (token.id) {
      case "projectIcon":
      case "projectName":
      case "environment":
      case "spacer":
        return sidebarCardSharedItem(
          token,
          {
            projectFavicon,
            projectDisplayName: props.projectDisplayName,
            environmentLabel: props.environmentLabel,
            environmentIcon,
            compactEnvironment,
          },
          titleStretches,
        );
      case "branch":
        if (!checkoutThread.branch) return null;
        return token.form === "compact" ? (
          compactBranch
        ) : (
          <span
            className={cn(
              "flex items-center gap-1.5",
              SIDEBAR_CARD_TEXT_CLASS_NAME,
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
        return issueBadge;
      case "agents":
        return (
          <span
            aria-hidden
            className={cn(
              "pointer-events-none inline-flex items-center gap-1",
              props.showsModelName ? "min-w-0" : "shrink-0",
            )}
          >
            {providerIcon}
            {props.showsModelName ? (
              <span className="truncate text-secondary-label text-meta">{modelLabel}</span>
            ) : null}
          </span>
        );
      case "time":
        return (
          // Inline, the status shrinks last rather than spilling, and its icon matches the line's text.
          <span
            className={cn(
              "min-w-0 shrink-[0.01] truncate tabular-nums [&_svg]:size-3.5",
              SIDEBAR_CARD_TEXT_CLASS_NAME,
            )}
          >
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
  const markedNodeFor = (token: SidebarRowToken) => {
    const node = nodeFor(token);
    return node === null ? null : (
      <span data-row-item={token.key} className="contents">
        {node}
      </span>
    );
  };
  const renderLine = (tokens: ReadonlyArray<SidebarRowToken>) =>
    sidebarCardLineItems(tokens, props.itemMarks ? markedNodeFor : nodeFor);
  const inFolderVariant = variant !== "card" && variant !== "slim";
  // Folder and outline rows sit under a heading and draw the title themselves: the title's line
  // keeps its other items, and every other line joins one line under it.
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
    <div className={sidebarCardLineClassName("bottom", cardShape, inFolderVariant)}>
      {renderLine(tokensFor("bottom"))}
    </div>
  );
  const titleLineItems = renderLine(tokensFor("middle"));
  const cardHeight = sidebarCardHeight(cardShape, resolvedLines);
  const shows = (id: SidebarRowItemId) => !props.layout.hidden.some((token) => token.id === id);

  if (variant !== "card") {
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
          : "[contain-intrinsic-size:auto_--spacing(9)]",
    );
    // Outline rows show no time, so the hover controls take their own room instead of covering
    // the traits at the end of the line.
    const controlsTakeRoom = outline && "group-any-hover/sidebar-row:static";
    return (
      <li
        data-thread-item={threadKey}
        {...sortableRootProps}
        {...(fileDropHandlers ?? {})}
        className={cn(
          "list-none",
          !outline && skipOffscreenClassName,
          sortable?.isDragging && "relative z-20",
          props.followsGroupDrag && "z-20 bg-(--sidebar)",
          // A dragged row sits at the depth the drop gives it.
          (props.dragInGroup ?? outline) && "ps-5",
          outline && "relative",
        )}
      >
        {outline && props.dragInGroup !== false ? (
          // One opacity group: the rail and the branch share pixels where they meet, and two
          // translucent lines add up there. It ends at the row surface.
          <span
            aria-hidden
            className={cn(
              "pointer-events-none absolute start-3 -top-px bottom-0 w-2",
              props.activeGroup
                ? "text-thread-group opacity-55"
                : "text-sidebar-foreground opacity-20",
            )}
          >
            {props.lastInGroup ? null : (
              <span className="absolute inset-y-0 start-0 w-px bg-current" />
            )}
            {/* Meets the middle of the title line at any interface font size. */}
            <span className="absolute start-0 top-0 h-[calc(--spacing(4.5)+1px)] w-full rounded-es-badge border-s border-b border-current" />
          </span>
        ) : null}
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
                  : "flex h-9 items-center gap-2.5 px-2.5",
                // Lines titles up with the folder name, past its chevron and icon.
                outline ? "ps-3" : inFolder && "ps-9",
              )}
              onClick={handleClick}
              onAuxClick={handleAuxClick}
              onMouseDown={handleMouseDown}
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
                    "opacity-55 grayscale dark:opacity-40 dark:grayscale-0 group-focus-within/sidebar-row:opacity-100 group-focus-within/sidebar-row:grayscale-0 group-hover/sidebar-row:opacity-100 group-hover/sidebar-row:grayscale-0",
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
            {outline && shows("projectIcon") ? projectFavicon : null}
            {draftIndicator}
            {title}
            {outline ? (
              // The title keeps most of the line: a long machine or model name truncates first.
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
            {isRegeneratingTitle ? (
              <span role="status" className="sr-only">
                <T>Regenerating title</T>
              </span>
            ) : null}
            {multiline || !shows("pullRequest") ? null : prBadge}
            {sortable?.isDragging ? (
              dragDestination
            ) : (
              <span
                className={cn(
                  "group/sidebar-status-slot relative ml-auto flex h-6 shrink-0 items-center justify-end",
                  !outline && "min-w-8",
                  props.sweepAction !== null && "hidden",
                  jumpHintLabel && JUMP_HINT_SLOT_CLASS_NAME,
                )}
              >
                <span
                  className={cn(
                    "inline-flex justify-end tabular-nums text-secondary-label",
                    variantAction === "unsettle" && "text-(--sidebar-settled-meta)",
                    !isWoke &&
                      ((props.settlementSupported && variantAction === "settle") ||
                      showSnoozeButton ||
                      outline
                        ? "group-has-[:focus-visible]/sidebar-status-slot:hidden group-any-hover/sidebar-row:hidden"
                        : "group-any-hover/sidebar-row:opacity-0"),
                    // The open menu takes the row's hover. A Woke label stays in the layout, or the
                    // buttons slide from under the pointer.
                    snoozeMenuOpen && !isWoke && "hidden",
                  )}
                >
                  {pendingSync ? (
                    <span className="text-meta">
                      <PendingSyncLabel />
                    </span>
                  ) : variantAction === "unsnooze" && props.snoozeWakeLabelText !== null ? (
                    <span className="inline-flex items-center gap-1 text-meta font-normal text-info-foreground">
                      <AlarmClockIcon aria-hidden className="size-3 shrink-0" />
                      <T>
                        <span className="sr-only">Snoozed until </span>
                        <Var>{props.snoozeWakeLabelText}</Var>
                      </T>
                    </span>
                  ) : (inFolder ? isWokeStatus : isWoke) ? (
                    <SidebarWokeLabel onDismiss={handleAcknowledgeWokeClick} />
                  ) : inFolder && topStatus ? (
                    // Folder rows have no status line, so the status takes the time slot.
                    // Outline rows keep the room for the title and show the icon alone.
                    <SidebarStatusLabel
                      environmentId={thread.environmentId}
                      compact
                      iconOnly={outline}
                      kind={topStatus}
                      label={topStatusLabel}
                      workingStartedAt={
                        topStatus === "working" || topStatus === "preparing"
                          ? resolveWorkingStartedAt(thread)
                          : topStatus === "waiting"
                            ? (thread.latestRun?.completedAt ?? null)
                            : null
                      }
                    />
                  ) : outline ? null : (
                    <span className="text-meta">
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
                {variantAction === "unsnooze" ? (
                  !props.snoozeSupported ? null : (
                    <SharedTooltipTrigger
                      side="right"
                      render={
                        <button
                          type="button"
                          aria-label={gt`Wake thread now`}
                          onClick={handleUnsnoozeClick}
                          onPointerDown={handleActionPointerDown}
                          className={cn(
                            "pointer-events-none absolute inset-y-0 right-0 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-badge bg-transparent text-muted-foreground opacity-0 outline-none transition-[opacity,color] hover:surface-ghost-hover hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:opacity-100",
                            isWoke && "group-any-hover/sidebar-row:static",
                            controlsTakeRoom,
                          )}
                        />
                      }
                      label={<T>Wake thread now</T>}
                    >
                      <AlarmClockOffIcon className="size-3.5" />
                    </SharedTooltipTrigger>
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
                          "pointer-events-none absolute inset-y-0 right-0 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-badge bg-transparent text-muted-foreground opacity-0 outline-none transition-[opacity,color] hover:surface-ghost-hover hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:opacity-100",
                          isWoke && "group-any-hover/sidebar-row:static",
                          controlsTakeRoom,
                        )}
                      />
                    }
                    label={<T>Un-settle thread</T>}
                  >
                    <Undo2Icon className="size-3.5" />
                  </SharedTooltipTrigger>
                ) : (
                  <span
                    className={cn(
                      "pointer-events-none absolute inset-y-0 right-0 -mr-2 flex items-stretch self-stretch opacity-0 transition-opacity has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:opacity-100",
                      !jumpHintLabel &&
                        "has-[:focus-visible]:static group-any-hover/sidebar-row:static",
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
                        fillSlot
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
                            className="inline-flex cursor-pointer items-center gap-1 self-stretch rounded-md bg-transparent px-2 text-meta text-muted-foreground outline-none transition-colors hover:surface-ghost-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          />
                        }
                        label={<T>Settle thread</T>}
                      >
                        <CheckIcon className="size-3" />
                        <T>Settle</T>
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
        props.dragInGroup && "ps-5",
      )}
      style={{ ...sortableRootProps.style, containIntrinsicSize: `auto ${cardHeight}` }}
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
            data-testid="sidebar-row-card"
            aria-busy={isRegeneratingTitle || undefined}
            className={rowSurfaceClassName}
            onClick={handleClick}
            onAuxClick={handleAuxClick}
            onMouseDown={handleMouseDown}
            onPointerEnter={intentPrefetch.onPointerEnter}
            onPointerLeave={intentPrefetch.onPointerLeave}
            onPointerDown={intentPrefetch.onPointerDown}
            onDoubleClick={handleDoubleClick}
            onKeyDown={handleKeyDown}
            onContextMenu={handleContextMenu}
          />
        }
      >
        <div
          className={sidebarCardBodyClassName(cardShape)}
          style={{ "--sidebar-card-height": cardHeight } as CSSProperties}
        >
          <div className={sidebarCardLineClassName("top", cardShape)}>
            {/* Clipped, so a crowded line cannot push the status slot and its hover controls out of
                the card. */}
            <div
              className={cn(
                "flex min-w-0 flex-1 items-center gap-1.5 overflow-x-clip",
                LINE_BADGE_ROOM_CLASS_NAME,
              )}
            >
              {draftIndicator}
              {renderLine(topTokens.slice(0, leadingTopTokens))}
              {/* Left of the status slot, the pin would slide when hover swaps the
                  label for the wider row controls. */}
              {pinIndicator}
              {hostPressureIcon}
              {renderLine(topTokens.slice(leadingTopTokens))}
            </div>
            {sortable?.isDragging ? (
              dragDestination
            ) : (
              <span
                className={cn(
                  "group/sidebar-status-slot relative ml-auto grid h-5 shrink-0 grid-flow-col auto-cols-max items-stretch justify-end text-meta font-normal",
                  // Room for the time or status only when the slot shows one.
                  statusInSlot && "min-w-8",
                  props.sweepAction !== null && "hidden",
                  jumpHintLabel && JUMP_HINT_SLOT_CLASS_NAME,
                )}
              >
                <span
                  data-row-item={props.itemMarks ? slotTime?.key : undefined}
                  className={cn(
                    isWokeStatus && statusInSlot && !pendingSync
                      ? "pointer-events-auto"
                      : "pointer-events-none group-has-[:focus-visible]/sidebar-status-slot:opacity-0 group-any-hover/sidebar-row:opacity-0",
                    "col-start-1 row-start-1 flex items-center self-center justify-self-end tabular-nums text-dim-foreground",
                    snoozeMenuOpen && "pointer-events-none opacity-0",
                  )}
                >
                  {statusInSlot && statusNode !== null ? (
                    statusNode
                  ) : timeInStatusSlot ? (
                    <RelativeTimeLabel timestamp={resolveThreadActivityTimestamp(thread)} />
                  ) : null}
                </span>
                {props.settlementSupported || showSnoozeButton || hasUnsentDraft ? (
                  <span
                    className={cn(
                      // Mouse clicks leave Settle focused; focus-within would pin controls over
                      // the status label after the pointer leaves. Use focus-visible instead.
                      "pointer-events-none absolute inset-y-0 right-0 row-start-1 flex items-stretch justify-self-end opacity-0 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:static has-[:focus-visible]:opacity-100 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:static group-any-hover/sidebar-row:opacity-100",
                      isWokeStatus ? "col-start-2" : "col-start-1",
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
                            className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-badge bg-transparent text-muted-foreground outline-none transition-colors hover:surface-ghost-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          />
                        }
                        label={<T>Discard draft</T>}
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
                            className="-me-1.5 inline-flex h-5 shrink-0 cursor-pointer items-center gap-1 rounded-badge bg-transparent px-1.5 text-muted-foreground outline-none transition-colors hover:surface-ghost-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          />
                        }
                        label={<T>Settle thread</T>}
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
            <div className={sidebarCardLineClassName("middle", cardShape)}>{titleLineItems}</div>
          )}
          {metaLine}
        </div>
      </ThreadHoverCardTrigger>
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
    : formatModelSlugName(thread.modelSelection.model);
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
            pullRequest={null}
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
              "group/sidebar-row group/v2-row flex min-h-9 w-full cursor-pointer items-center gap-1.5 rounded-control px-2.5 py-1 text-left text-body outline-none",
              props.isHighlighted || props.isRouteActive
                ? "surface-sidebar-row-selected text-strong-foreground"
                : "text-dim-foreground hover:surface-sidebar-row-hover hover:text-sidebar-foreground",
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
            <span className="min-w-8 shrink-0 text-right text-meta text-dim-foreground tabular-nums">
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
