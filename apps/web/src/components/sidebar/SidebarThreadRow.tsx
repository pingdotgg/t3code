import { formatModelSlugName } from "@t3tools/shared/model";
import { projectMonogram } from "@t3tools/shared/projectMonogram";
import { useSharedThreadPullRequestBadge } from "~/state/pullRequests";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { asLaunchingThread } from "@t3tools/client-runtime/state/thread-inbox";
import { ProjectMonogram } from "../ProjectMonogram";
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
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind, ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuSource } from "@t3tools/contracts/ipc";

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
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type FocusEvent as ReactFocusEvent,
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
import {
  captainRequestThreadsAtom,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads";
import {
  captainCounts,
  captainCountsText,
  captainRowLine,
  captainRowStatus,
  captainWork,
  type CaptainWorker,
  withCaptainRequests,
} from "@t3tools/client-runtime/state/captain";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as Atom from "effect/reactivity/Atom";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "../../state/session";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import { parseTimestampDate } from "../../timestampFormat";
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
  resolveThreadListRowStatus,
  shouldRecedeThreadListRow,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import {
  animateSidebarLayoutChanges,
  resolveSidebarRowAccessibility,
  type SidebarDropVerb,
  type SidebarSection,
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
  useLinkedThreadPullRequestWithSupport,
  ThreadSearchPullRequestNumber,
} from "../ThreadStatusIndicators";
import {
  pickSnoozePreset,
  resolveSnoozePresets,
  snoozeWakeLabel,
  type SnoozePreset,
} from "../Sidebar.snooze";
import { useQuietThreadShell } from "../../state/entities";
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
import { useOwnerWindow } from "~/lib/ownerWindow";
import { visibleClock } from "~/lib/visibleClock";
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
  | "initials"
  | "accentColor"
  | "acpRegistryAgentId"
  | "acpRegistryIconUrl"
  | "models"
>;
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
export function RelativeTimeLabel(props: { timestamp: string | null }) {
  const nowMinute = useNowMinute();
  const m = useMessages();
  return props.timestamp === null
    ? null
    : formatCompactRelativeTime(props.timestamp, m, Date.parse(`${nowMinute}:00.000Z`));
}

export function SnoozeWakeLabel(props: { snoozedUntil: string }) {
  const nowMinute = useNowMinute();
  const m = useMessages();
  return snoozeWakeLabel(props.snoozedUntil, { now: `${nowMinute}:00.000Z` }, m);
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
  const clock = visibleClock(secondTick, useOwnerWindow());
  const shownMs = useSyncExternalStore(clock.subscribe, readShownMs, readShownMs);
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

// The compact provider's account tab ring reaches past the icon's right edge, and the tab hangs
// below it. A clipped line ending in it keeps room past its right edge without moving its items.
const LINE_BADGE_ROOM_CLASS_NAME = "-mr-0.75 pr-0.75";
const DIMMED_PROJECT_ICON_CLASS_NAME =
  "opacity-40 grayscale group-focus-within/sidebar-row:opacity-100 group-focus-within/sidebar-row:grayscale-0 group-hover/sidebar-row:opacity-100 group-hover/sidebar-row:grayscale-0";

export function SidebarProviderStack(props: {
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
      badgeText={currentEntry.initials}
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
  providerEntryByInstanceId,
  branchMismatch,
  activity,
}: {
  thread: SidebarThreadSummary;
  project: ProjectFaviconProject | null;
  projectIconFallbacks: ReadonlyArray<ProjectFaviconProject>;
  projectDisplayName: string | null;
  environmentLabel: string | null;
  environmentMachine: EnvironmentMachineKind;
  providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
  activity?: ReactNode;
  branchMismatch: {
    threadBranch: string;
    currentBranch: string;
  } | null;
}) {
  const modelInstanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
  const providerEntry = providerEntryByInstanceId.get(modelInstanceId) ?? null;
  const showInstanceBadge =
    providerEntry !== null &&
    shouldShowInstanceBadge(providerEntry, providerEntryByInstanceId.values());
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
  const driverKind = providerEntry?.driverKind ?? null;
  const worktreePath = thread.worktreePath?.trim();
  const previousProviderNames = thread.providerInstanceHistory
    .filter((instanceId) => instanceId !== modelInstanceId)
    .map((instanceId) => providerEntryByInstanceId.get(instanceId)?.displayName ?? instanceId);
  const supportsMultiplePullRequests = useSupportsMultiplePullRequests(thread.environmentId);
  const gt = useGT();
  const m = useMessages();
  const terminalStatus = terminalStatusFromRunningIds(runningTerminalIds, m);
  return (
    <>
      <ThreadHoverCard
        title={thread.title}
        footer={
          supportsMultiplePullRequests &&
          thread.pullRequests.some((link) => link.source !== "stack-dismissed") ? (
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
        {activity}
        {thread.captain?.status ? (
          <div className="text-foreground/75" dir={textDirection(thread.captain.status)}>
            {thread.captain.status}
          </div>
        ) : null}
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
              {terminalProcessLabel(runningTerminalIds.length, m)}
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
  prepare: boolean;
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
  // Keep a native tab stop in every row. A reverse Tab or direct focus can
  // land on the button before the row has ever been hovered or focused.
  const transferFocus = useRef(false);
  const ready = props.prepare || open;
  // Attach only to the prepared trigger so cold rows need no layout effect.
  const restoreFocus = (button: HTMLButtonElement | null) => {
    if (!button || !transferFocus.current) return;
    transferFocus.current = false;
    const doc = button.ownerDocument;
    if (!doc.activeElement || doc.activeElement === doc.body) {
      button.focus({ preventScroll: true });
    }
  };
  const button = (
    <button
      type="button"
      ref={ready ? restoreFocus : undefined}
      {...(!ready && {
        "aria-haspopup": "menu" as const,
        "aria-expanded": false,
        onFocus: (event: ReactFocusEvent<HTMLButtonElement>) => {
          const node = event.currentTarget;
          transferFocus.current = node.ownerDocument.activeElement === node;
        },
        onBlur: () => {
          transferFocus.current = false;
        },
        // A press can arrive before pointerover commits. Keep touch taps on
        // the native button through click, without opening on a scroll gesture.
        onPointerDown: (event: ReactPointerEvent) => {
          if (event.pointerType === "touch" || event.button !== 0 || !event.isPrimary) return;
          // Replacing this button can retarget the compatibility mousedown to the
          // row, which dismisses the menu we just opened.
          event.preventDefault();
          event.stopPropagation();
          onOpenChange(true);
        },
        onMouseDown: (event: ReactMouseEvent) => event.preventDefault(),
      })}
      aria-label={onDismissWoke ? gt`Woke from snooze` : gt`Snooze thread`}
      onClick={(event) => {
        event.stopPropagation();
        if (!ready) onOpenChange(true);
      }}
      onDoubleClick={(event) => event.stopPropagation()}
      className={cn(
        "inline-flex h-full cursor-pointer items-center gap-0.5 rounded-md bg-transparent px-1.5 text-xs",
        onDismissWoke ? "text-info-foreground" : "text-muted-foreground hover:text-foreground",
      )}
    />
  );
  const trigger = (
    <SharedTooltipTrigger
      render={ready ? <MenuTrigger render={button} /> : button}
      label={onDismissWoke ? gt`Woke from snooze` : <T>Snooze thread</T>}
    >
      {onDismissWoke ? (
        <AlarmClockFilledIcon className="size-3" />
      ) : (
        <ClockIcon className="size-3" />
      )}
    </SharedTooltipTrigger>
  );
  if (!ready) return trigger;
  const presets = open
    ? // oxlint-disable-next-line react/purity -- Presets are resolved only while the menu is open, so each opening reads a fresh time.
      resolveSnoozePresets(new Date(), timestampFormat, environmentId, messages)
    : [];
  return (
    <Menu open={open} onOpenChange={onOpenChange}>
      {trigger}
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
              const picked = pickSnoozePreset(
                presets,
                preset.id,
                timestampFormat,
                environmentId,
                messages,
              );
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
  /** What a captain says, on a line under its title. */
  captainLine?: boolean;
}): number {
  return (
    (16 +
      20 +
      (input.middleFolds ? 0 : 24) +
      (input.bottomFolds ? 0 : input.titleLine === "bottom" ? 22 : 18) +
      (input.captainLine ? 18 : 0) +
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
  const thread = useSidebarRowThread(rowProps.thread);
  // Keyed by variant so a card/slim switch remounts the row.
  return <SidebarThreadRow key={rowProps.variant} {...rowProps} thread={thread} sortable={bag} />;
}

function useSidebarRowThread(arranged: SidebarThreadSummary) {
  const liveThread = useQuietThreadShell(scopeThreadRef(arranged.environmentId, arranged.id));
  // A runtime on the arranged copy but not the run-less live shell is the list's launch overlay.
  return liveThread === null
    ? arranged
    : arranged.runtime !== null
      ? asLaunchingThread(liveThread)
      : liveThread;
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
  input: CircleHelpFilledIcon,
  action: UserAlertFilledIcon,
  request: UserFilledIcon,
  approval: ShieldAlertFilledIcon,
  failed: CircleAlertFilledIcon,
  done: CircleCheckFilledIcon,
  woke: AlarmClockFilledIcon,
} as const;

export function TopStatusIcon(props: {
  icon: keyof typeof TOP_STATUS_ICONS;
  className?: string | undefined;
}) {
  const Icon = TOP_STATUS_ICONS[props.icon];
  // Icons center on the line box; Inter's caps sit half a pixel above its middle.
  return (
    <Icon aria-hidden className={cn("size-3.5 shrink-0 -translate-y-[0.5px]", props.className)} />
  );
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

/** Resolves a thread row's status and top-right badge; null `topStatus` leaves the slot to time. */
export function resolveSidebarThreadStatus(
  thread: SidebarThreadSummary,
  lastVisitedAt: string | undefined,
  wokeAt: string | null,
  gt: ReturnType<typeof useGT>,
) {
  const isUnread = hasUnseenCompletion({ ...thread, lastVisitedAt });
  const status = resolveThreadListRowStatus({ ...thread, lastVisitedAt });
  const wokeAtDate = wokeAt === null ? null : parseTimestampDate(wokeAt);
  const lastVisitedDate = lastVisitedAt === undefined ? null : parseTimestampDate(lastVisitedAt);
  const isWoke =
    wokeAtDate !== null &&
    (lastVisitedDate === null || lastVisitedDate < wokeAtDate) &&
    thread.settledOverride !== "settled";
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
      : resolveThreadStatusPresentation(gt, {
          status,
          goal: thread.goal?.status === "active",
          woke: isWoke,
          unread: isUnread,
        });
  return { status, topStatus, isWoke, isUnread };
}

export function ThreadTopStatusLabel(props: {
  topStatus: NonNullable<ReturnType<typeof resolveSidebarThreadStatus>["topStatus"]>;
  status: ThreadListStatus;
  thread: Pick<SidebarThreadSummary, "environmentId" | "goal" | "latestRun" | "runtime">;
  /** Set for a captain, whose threads can have started before its own turn. */
  workingSince?: string | null;
}) {
  const { topStatus, status, thread } = props;
  const durationStart =
    props.workingSince ??
    (status === "preparing" || status === "working"
      ? resolveWorkingStartedAt(thread)
      : status === "waiting"
        ? (thread.latestRun?.completedAt ?? null)
        : null);
  return (
    <span className={cn("inline-flex items-center gap-1 font-medium", topStatus.className)}>
      <TopStatusIcon icon={topStatus.icon} />
      {/* Not a live region: a collapsed sidebar is inert, so
          BackgroundThreadAnnouncer and the open thread's
          timeline speak status changes instead. */}
      {topStatus.label}
      {durationStart !== null ? (
        <span aria-hidden>
          <WorkingDuration environmentId={thread.environmentId} startedAt={durationStart} />
        </span>
      ) : null}
    </span>
  );
}

type SidebarThreadRowProps = {
  thread: SidebarThreadSummary;
  // "folder" is a one-line row inside a boring sidebar project folder;
  // "folder-multiline" adds the card's top and bottom line items under it.
  // "outline" is a row under a thread group.
  variant: "card" | "slim" | "folder" | "folder-multiline" | "outline";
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
  snoozedUntil: string | null;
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

// Mounted only while renaming, so each rename starts uncommitted.
function ThreadRenameInput(props: {
  title: string;
  onTitleChange: (title: string) => void;
  onCommit: () => void;
  onCancel: () => void;
  className?: string | undefined;
}) {
  // Enter and Escape blur the input before or as it unmounts; that blur must not commit again.
  const settledRef = useRef(false);
  const gt = useGT();
  // The narrow sidebar's sheet takes focus when a focused input is removed, so move it to the row
  // first. The row's details card stays off until the rename closes; there it would cover the next
  // row. In the wide sidebar, sidebarTree restores focus.
  const settle = (input: HTMLInputElement) => {
    settledRef.current = true;
    input
      .closest<HTMLElement>('[data-mobile="true"] [data-sidebar-row]')
      ?.focus({ preventScroll: true });
  };
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      settle(event.currentTarget);
      props.onCommit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      settle(event.currentTarget);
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

const NO_REQUEST_THREADS_ATOM = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([]);
const NO_CAPTAIN_WORKERS_ATOM = Atom.make<ReadonlyArray<CaptainWorker>>([]);

function useSidebarRowStatus(
  thread: SidebarThreadSummary,
  wokeAt: string | null,
  gt: ReturnType<typeof useGT>,
) {
  const isCaptain = !!thread.captain;
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const threadKey = scopedThreadKey(threadRef);
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[threadKey]);
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt);
  const captainNeeds = useAtomValue(
    isCaptain ? captainRequestThreadsAtom(threadRef) : NO_REQUEST_THREADS_ATOM,
  );
  const resolvedStatus = resolveSidebarThreadStatus(
    withCaptainRequests(thread, captainNeeds),
    lastVisitedAt,
    wokeAt,
    gt,
  );
  const { isUnread, isWoke } = resolvedStatus;
  const captainWorkers = useAtomValue(
    isCaptain ? environmentThreadShells.captainWorkersAtom(threadRef) : NO_CAPTAIN_WORKERS_ATOM,
  );
  const { status, workingSince } = isCaptain
    ? captainRowStatus(resolvedStatus.status, thread, captainWork(captainWorkers, captainNeeds))
    : { status: resolvedStatus.status, workingSince: null };
  const topStatus =
    status === resolvedStatus.status
      ? resolvedStatus.topStatus
      : resolveThreadStatusPresentation(gt, {
          status,
          goal: false,
          woke: false,
          unread: false,
        });
  return { threadRef, threadKey, captainNeeds, status, topStatus, isUnread, isWoke, workingSince };
}

const NO_INTENT_PREFETCH = {
  onPointerEnter: undefined,
  onPointerLeave: undefined,
  onPointerDown: undefined,
} as const;

const rowToken = (id: SidebarRowItemId): SidebarRowToken => ({ id, form: null, key: id });

/** A captain's card names it and says how its threads are doing, whatever rows show. */
const CAPTAIN_CARD_LAYOUT: SidebarRowLayout = {
  top: [rowToken("title")],
  middle: [],
  bottom: [
    rowToken("projectIcon"),
    rowToken("projectName"),
    rowToken("spacer"),
    rowToken("subagents"),
    rowToken("pullRequest"),
    rowToken("time"),
  ],
  hidden: [],
  keepLines: ["bottom"],
};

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
  const isCaptain = !!thread.captain;
  const isCaptainCard = isCaptain && variant === "card";
  const layout = isCaptainCard ? CAPTAIN_CARD_LAYOUT : props.layout;
  const { threadRef, threadKey, captainNeeds, status, topStatus, isUnread, isWoke, workingSince } =
    useSidebarRowStatus(thread, props.wokeAt, gt);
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
  const isSelected = useThreadSelectionStore((state) => state.selectedThreadKeys.has(threadKey));
  const openPrLink = useOpenPrLink();
  const runningTerminalIds = useThreadRunningTerminalIds({
    environmentId: thread.environmentId,
    threadId: thread.id,
  });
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

  // One-line rows have no room for it; their hover card has the status.
  const captainLine =
    isCaptainCard || (isCaptain && (variant === "folder-multiline" || variant === "outline"))
      ? captainRowLine(thread, captainNeeds, messages)
      : null;
  const captainThreads = isCaptain ? captainCounts(thread, captainNeeds) : null;
  const captainCountsLabel = captainThreads ? captainCountsText(captainThreads, messages) : null;
  // The line under the title counts them in words while the captain has said nothing.
  const captainBadgeCount = (captainLine ?? captainThreads)?.working ?? 0;
  const shouldRecede =
    !(isCaptain && variant !== "slim") &&
    shouldRecedeThreadListRow({
      status,
      isUnread,
      isWoke,
      isActive: props.isActive,
      isSelected,
    });
  const isWokeStatus = topStatus?.icon === "woke";

  const branchMismatch = resolveLocalCheckoutBranchMismatch({
    effectiveEnvMode: thread.worktreePath === null ? "local" : "worktree",
    activeWorktreePath: thread.worktreePath,
    activeThreadBranch: thread.branch,
    currentGitBranch: visibleGitStatus?.refName ?? null,
  });
  const prStatus = prStatusIndicator(pr, linkedPullRequestStatus?.sourceControlProvider, messages);

  const projectIconFallbacks = props.projectIconFallbacks ?? [];
  const detailsTooltip = (
    <SidebarThreadTooltip
      thread={checkoutThread}
      project={props.project}
      projectIconFallbacks={projectIconFallbacks}
      projectDisplayName={props.projectDisplayName}
      environmentLabel={props.environmentLabel}
      environmentMachine={props.environmentMachine}
      providerEntryByInstanceId={props.providerEntryByInstanceId}
      branchMismatch={branchMismatch}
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
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey
    ) {
      return;
    }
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
    // Enter held to save a rename keeps repeating on the row, which takes focus back.
    if (!event.repeat) onThreadActivate(threadRef);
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
  // Defer each menu root until the first interaction with its row. Keep it
  // mounted from then on so the menu owns the original press and key events.
  const [snoozePrepared, setSnoozePrepared] = useState(false);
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
  const prepareSnooze =
    showSnoozeButton && !snoozePrepared
      ? (event: ReactPointerEvent | ReactFocusEvent) => {
          if (!("pointerType" in event) || event.pointerType !== "touch") setSnoozePrepared(true);
        }
      : undefined;
  const handleSnoozeOpenChange = (nextOpen: boolean) => {
    if (nextOpen) setSnoozePrepared(true);
    setSnoozeMenuOpen(nextOpen);
  };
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
    thread.captain &&
      "data-thread-move-over:ring-2 data-thread-move-over:ring-inset data-thread-move-over:ring-primary/70",
    isCaptainCard &&
      "rounded-lg bg-sidebar bg-linear-to-b ring-1 ring-inset ring-sidebar-foreground/10 hover:bg-sidebar",
    // Opaque, or the cards under it show through: row colors are translucent, so they tint this one.
    isCaptainCard &&
      (props.isActive || isSelected
        ? "from-sidebar-row-active to-sidebar-row-active"
        : "from-sidebar-row-hover/70 to-sidebar-row-hover/70 hover:from-sidebar-row-hover hover:to-sidebar-row-hover"),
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
    statusLabel:
      [pendingSync ? gt`Pending` : topStatus?.label, captainLine?.text]
        .filter(Boolean)
        .join(", ") || null,
    projectDisplayName: props.projectDisplayName,
    isActive: props.isActive,
  });

  // A spacer on the title's line takes the free space, so the title keeps its natural width.
  const titleStretches =
    variant !== "card" ||
    !(["top", "middle", "bottom"] as const).some(
      (line) =>
        layout[line].some((token) => token.id === "title") &&
        layout[line].some((token) => token.id === "spacer"),
    );
  // Cards can let a long title wrap onto a second line; slim and folder rows stay one line.
  const titleWraps =
    variant === "card" &&
    (["top", "middle", "bottom"] as const).some((line) =>
      layout[line].some((token) => token.id === "title" && token.form === "wrap"),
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
        // A wrapped title keeps one weight: a heavier selected one can take a second line.
        shouldRecede || titleWraps ? "font-normal" : "font-medium",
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
      )}
      dir={textDirection(thread.title)}
    >
      {thread.title}
      {isRegeneratingTitle ? (
        <ActivityShimmerOverlay className="truncate">{thread.title}</ActivityShimmerOverlay>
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
  const worktreePath = props.project?.isScratch
    ? null
    : checkoutThread.worktreePath?.trim() || null;
  // A worktree's own icon names its branch too, so icon only keeps it for worktree threads.
  const compactBranch = worktreePath ? (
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
      label={<bdi dir="ltr">{checkoutThread.branch}</bdi>}
    >
      <GitBranchIcon aria-hidden className="size-3 shrink-0 text-icon-muted" />
    </SharedTooltipTrigger>
  ) : null;
  const worktreeIndicator = worktreePath ? (
    <ThreadWorktreeIndicator thread={checkoutThread} />
  ) : null;
  const branchLabel =
    checkoutThread.branch ||
    (worktreePath
      ? visibleGitStatus?.isRepo === false
        ? formatWorktreePathForDisplay(worktreePath)
        : gt`Detached HEAD`
      : null);
  const branchName = branchLabel ? <MiddleTruncate value={branchLabel} showTitle={false} /> : null;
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
  const subagentsBadge = isCaptain ? (
    captainCountsLabel !== null && captainBadgeCount > 0 ? (
      <SharedTooltipTrigger
        render={
          <span
            role="img"
            aria-label={captainCountsLabel}
            className="inline-flex shrink-0 items-center gap-1 text-secondary-label text-xs tabular-nums"
          />
        }
        side="top"
        label={captainCountsLabel}
      >
        <BotIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
        {captainBadgeCount}
      </SharedTooltipTrigger>
    ) : null
  ) : runningSubagents > 0 ? (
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
    <ThreadTopStatusLabel
      topStatus={topStatus}
      status={status}
      thread={thread}
      workingSince={workingSince}
    />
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
        if (!checkoutThread.branch && !worktreePath) return null;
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
        return issueBadge;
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
          <span className="min-w-0 shrink-[0.01] truncate text-secondary-label text-xs tabular-nums *:align-top [&_svg]:size-3.5">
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
      layout[line].some((token) => token.id === "title"),
    ) ?? "middle";
  // Under Fit, a wrapped title takes a second line only when it needs one. Same height reserves it,
  // and so does the top line, where hover controls narrow the title and would make it rewrap.
  const titleGrows = titleWraps && titleLine !== "top" && layout.keepLines.length === 0;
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
  const outlineEnd = (["pullRequest", "agents"] as const).flatMap((id) =>
    [...layout.top, ...layout.middle, ...layout.bottom].filter(
      (token) => endsOutline(token) && token.id === id,
    ),
  );
  const joinedLine = withoutStraySpacers(
    (["top", "middle", "bottom"] as const)
      .filter((line) => line !== titleLine)
      .flatMap((line) => withoutFolderItems(layout[line]))
      .concat(outlineEnd),
  );
  // In the row layout an end sits right after a spacer, or after a title stretching on a line
  // without one. The joined line has no title, and may have lost its spacers, so it adds one back.
  const sitsRight = (token: SidebarRowToken) => {
    const line =
      (["top", "middle", "bottom"] as const)
        .map((name) => layout[name])
        .find((tokens) => tokens.includes(token)) ?? [];
    const before = line.slice(0, line.indexOf(token));
    return (
      before.some((item) => item.id === "spacer") ||
      (before.some((item) => item.id === "title") && !line.some((item) => item.id === "spacer"))
    );
  };
  // The provider icon decides, or the pull request when it is the only end item that draws.
  const endLead = outlineEnd.filter((token) => nodeFor(token) !== null).at(-1);
  const endSitsRight = endLead !== undefined && sitsRight(endLead);
  const underTitleLine =
    endSitsRight && !joinedLine.some((token) => token.id === "spacer")
      ? [
          ...joinedLine.slice(0, -outlineEnd.length),
          { id: "spacer", form: null, key: "outline-end-spacer" } satisfies SidebarRowToken,
          ...outlineEnd,
        ]
      : joinedLine;
  const resolvedLines = resolveSidebarRowLines(
    inFolderVariant
      ? {
          lines: {
            top: [],
            middle: withoutFolderItems(layout[titleLine]),
            bottom: underTitleLine,
          },
          titleLine: "middle",
          // The merged line keeps whenever any of the card's lines is kept. Outline rows keep it
          // when an end item draws, so the provider icon stays under the title.
          keepLines:
            layout.keepLines.length > 0 || (variant === "outline" && endLead !== undefined)
              ? ["bottom"]
              : [],
          hasContent: (token) => nodeFor(token) !== null,
        }
      : {
          lines: layout,
          titleLine,
          keepLines: layout.keepLines,
          hasContent: (token) => nodeFor(token) !== null,
        },
  );
  const middleFolds = resolvedLines.middle === null;
  const bottomFolds = resolvedLines.bottom === null;
  const tokensFor = (line: "top" | "middle" | "bottom") => resolvedLines[line] ?? [];
  // A time that ends the top line sits in the status slot, where hover swaps it for row controls.
  // Read from the layout: agents folded in from another line join after it.
  const slotTime = layout.top.at(-1)?.id === "time" ? layout.top.at(-1) : undefined;
  const timeInStatusSlot = slotTime !== undefined;
  // A hidden time leaves the status in the corner, so a status never goes missing.
  const statusInSlot = timeInStatusSlot || layout.hidden.some((token) => token.id === "time");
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
  const captainLineNode =
    captainLine === null ? null : (
      <div
        className="mt-0.5 h-4 truncate text-sidebar-foreground/75 text-xs leading-4"
        dir={textDirection(captainLine.text)}
      >
        {captainLine.text}
      </div>
    );
  const titleLineItems = renderLine("middle", tokensFor("middle"));
  // Matches the rendered height so content-visibility reserves the right space before a row paints.
  // A growing title is hinted at one line: a card that has not painted yet can be one line short.
  // Summed in px at the 16px default, then set in rem so the card grows with the interface font
  // size like its contents do.
  const cardHeight = `${sidebarCardHeightRem({
    middleFolds,
    bottomFolds,
    titleLine,
    reservesWrappedTitle: titleWraps && !titleGrows,
    captainLine: captainLine !== null,
  })}rem`;
  const shows = (id: SidebarRowItemId) => !layout.hidden.some((token) => token.id === id);

  if (variant !== "card") {
    const outline = variant === "outline";
    const multiline = variant === "folder-multiline" || outline;
    const inFolder = variant === "folder" || multiline;
    // content-visibility clips a box's contents to that box, and an outline row's connector crosses
    // the 1px gap above the row. So an outline row skips its surface, not the whole item. The hint
    // sizes the content box, so the surface's hint leaves out its own block padding.
    const linesUnderTitle = multiline
      ? (metaLine === null ? 0 : 1) + (captainLine === null ? 0 : 1)
      : 0;
    const skipOffscreenClassName = cn(
      "[content-visibility:auto]",
      outline
        ? [
            "[contain-intrinsic-size:auto_--spacing(6)]",
            "[contain-intrinsic-size:auto_--spacing(10.5)]",
            "[contain-intrinsic-size:auto_--spacing(15)]",
          ][linesUnderTitle]
        : [
            "[contain-intrinsic-size:auto_--spacing(9)]",
            "[contain-intrinsic-size:auto_--spacing(13.5)]",
            "[contain-intrinsic-size:auto_--spacing(18)]",
          ][linesUnderTitle],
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
          sortable?.isDragging && "relative z-20",
          props.followsGroupDrag && "z-20 bg-sidebar",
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
              "text-sidebar-foreground",
              props.activeGroup ? "opacity-40" : "opacity-20",
            )}
          >
            {props.lastInGroup ? null : (
              <span className="absolute inset-y-0 start-0 border-s border-current" />
            )}
            {/* Meets the middle of the title line at any interface font size. */}
            <span className="absolute start-0 top-0 h-[calc(--spacing(4.5)+1px)] w-full rounded-es border-s border-b border-current" />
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
              onFocusCapture={prepareSnooze}
              onPointerOverCapture={prepareSnooze}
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
            {inFolder || !shows("projectIcon") ? null : (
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
            {outline && shows("projectIcon") ? projectFavicon : null}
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
                  "relative flex h-6 shrink-0 items-center justify-end",
                  outline ? "-ml-2.5 *:not-empty:ml-2.5" : "ml-auto min-w-8",
                  props.sweepAction !== null && "hidden",
                  jumpHintLabel && JUMP_HINT_SLOT_CLASS_NAME,
                )}
              >
                <span
                  className={cn(
                    "inline-flex justify-end tabular-nums text-secondary-label transition-opacity",
                    hoverControlRenders && "group-any-hover/sidebar-row:opacity-0",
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
                  ) : variantAction === "unsnooze" && props.snoozedUntil !== null ? (
                    <span className="inline-flex items-center gap-1 text-xs text-info-foreground tabular-nums">
                      {/* The clock tells a wake time from an age at a glance. */}
                      <AlarmClockIcon aria-hidden className="size-3" />
                      <SnoozeWakeLabel snoozedUntil={props.snoozedUntil} />
                    </span>
                  ) : (inFolder || isWokeStatus) && topStatus ? (
                    // Folder rows have no status line, so the status takes the time slot.
                    // Outline rows keep the room for the title and show the icon alone.
                    <span
                      className={cn(
                        "inline-flex items-center gap-1 text-xs font-medium",
                        topStatus.className,
                      )}
                    >
                      <TopStatusIcon icon={topStatus.icon} />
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
                      showSnoozeButton && "group-any-hover/sidebar-row:static",
                      controlsTakeRoom,
                      showSnoozeButton && "has-[:focus-visible]:static",
                      snoozeMenuOpen && "pointer-events-auto static opacity-100",
                    )}
                  >
                    {showSnoozeButton ? (
                      <SnoozeMenuButton
                        prepare={snoozePrepared}
                        open={snoozeMenuOpen}
                        onOpenChange={handleSnoozeOpenChange}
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
          {multiline ? captainLineNode : null}
          {multiline ? metaLine : null}
        </ThreadHoverCardTrigger>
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
        isCaptainCard && "relative isolate pb-3",
        sortable?.isDragging && "relative z-20",
        props.dragInGroup && "ps-5",
      )}
      style={{ ...sortableRootProps.style, containIntrinsicSize: `auto ${cardHeight}` }}
    >
      {isCaptainCard ? (
        // The threads it runs, tucked under its card: more is in here, and it opens from here.
        <>
          <span
            aria-hidden
            className="absolute inset-x-3.5 bottom-1 -z-1 h-4 rounded-b-lg border border-sidebar-foreground/10 bg-sidebar opacity-70"
          />
          <span
            aria-hidden
            className="absolute inset-x-1.5 bottom-2 -z-1 h-4 rounded-b-lg border border-sidebar-foreground/10 bg-sidebar"
          />
        </>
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
            data-testid="sidebar-row-card"
            aria-busy={isRegeneratingTitle || undefined}
            className={rowSurfaceClassName}
            onClick={handleClick}
            onFocusCapture={prepareSnooze}
            onPointerOverCapture={prepareSnooze}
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
                      : cn(
                          "pointer-events-none group-has-[:focus-visible]/sidebar-status-slot:absolute group-has-[:focus-visible]/sidebar-status-slot:right-0 group-has-[:focus-visible]/sidebar-status-slot:opacity-0 group-any-hover/sidebar-row:absolute group-any-hover/sidebar-row:right-0 group-any-hover/sidebar-row:opacity-0",
                          // The open menu takes the row's hover, so it holds the label where hover
                          // put it.
                          snoozeMenuOpen && "absolute right-0 opacity-0",
                        ),
                    "flex items-center self-center justify-self-end tabular-nums text-secondary-label",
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
                        prepare={snoozePrepared}
                        open={snoozeMenuOpen}
                        onOpenChange={handleSnoozeOpenChange}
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
          {captainLineNode}
          {middleFolds ? null : (
            <div
              className={cn(
                "mt-1 flex min-w-0 gap-1.5 overflow-x-clip",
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
    </li>
  );
});

const scrollHighlightedResultIntoView = (node: HTMLElement | null) => {
  node?.scrollIntoView({ block: "nearest" });
};

function useThreadPreview(arranged: SidebarThreadSummary, wokeAt: string | null) {
  const gt = useGT();
  const thread = useSidebarRowThread(arranged);
  return { thread, ...useSidebarRowStatus(thread, wokeAt, gt) };
}

export function GroupMemberPreview(props: { thread: SidebarThreadSummary; wokeAt: string | null }) {
  const { thread, status, topStatus, workingSince } = useThreadPreview(props.thread, props.wokeAt);
  return (
    <div className="flex items-center justify-between gap-4">
      <span className="min-w-0 truncate" dir={textDirection(thread.title)}>
        {thread.title}
      </span>
      <span className="shrink-0">
        {topStatus ? (
          <ThreadTopStatusLabel
            topStatus={topStatus}
            status={status}
            thread={thread}
            workingSince={workingSince}
          />
        ) : (
          <RelativeTimeLabel timestamp={resolveThreadActivityTimestamp(thread)} />
        )}
      </span>
    </div>
  );
}

export function SidebarPreviewBadge({
  status,
  children,
  className,
}: {
  status: ReturnType<typeof resolveSidebarThreadStatus>["topStatus"];
  children?: ReactNode;
  className?: string;
}) {
  if (!status && !children) return null;
  return (
    <span
      className={cn(
        "flex h-3.5 min-w-3.5 items-center justify-center text-2xs leading-none font-medium tabular-nums",
        status?.icon !== "approval" && "rounded-full bg-sidebar",
        className,
      )}
    >
      {status ? (
        <>
          <TopStatusIcon icon={status.icon} className={cn("translate-y-0", status.className)} />
          <span className="sr-only">{status.label}</span>
        </>
      ) : (
        children
      )}
    </span>
  );
}

export const SidebarThreadPreview = memo(function SidebarThreadPreview(
  props: Pick<
    SidebarThreadRowProps,
    | "thread"
    | "isActive"
    | "wokeAt"
    | "project"
    | "projectDisplayName"
    | "projectIconFallbacks"
    | "environmentLabel"
    | "environmentMachine"
    | "providerEntryByInstanceId"
    | "onThreadActivate"
  > & { groupRowId: string | undefined },
) {
  const { thread, threadRef, threadKey, status, topStatus, workingSince } = useThreadPreview(
    props.thread,
    props.wokeAt,
  );
  const accessibility = resolveSidebarRowAccessibility({
    title: thread.title,
    statusLabel: topStatus?.label ?? null,
    projectDisplayName: props.projectDisplayName,
    isActive: props.isActive,
  });
  return (
    <ThreadHoverCardTrigger
      align="center"
      sideOffset={8}
      card={
        <SidebarThreadTooltip
          thread={thread}
          project={props.project}
          projectIconFallbacks={props.projectIconFallbacks ?? []}
          projectDisplayName={props.projectDisplayName}
          environmentLabel={props.environmentLabel}
          environmentMachine={props.environmentMachine}
          providerEntryByInstanceId={props.providerEntryByInstanceId}
          branchMismatch={null}
          activity={
            <div className="flex items-center justify-between gap-3">
              {topStatus ? (
                <ThreadTopStatusLabel
                  topStatus={topStatus}
                  status={status}
                  thread={thread}
                  workingSince={workingSince}
                />
              ) : null}
              <RelativeTimeLabel timestamp={resolveThreadActivityTimestamp(thread)} />
            </div>
          }
        />
      }
      render={
        <button
          type="button"
          ref={props.isActive ? scrollHighlightedResultIntoView : undefined}
          data-sidebar-row={threadKey}
          data-sidebar-parent={props.groupRowId}
          aria-label={accessibility.label}
          aria-current={accessibility.current}
          onClick={(event) => {
            // Native buttons also emit clicks for modified Enter and Space shortcuts.
            if (
              event.detail === 0 &&
              (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)
            ) {
              return;
            }
            props.onThreadActivate(threadRef);
          }}
          className={cn(
            "relative flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            !props.groupRowId && "mb-1 last:mb-2",
            props.isActive
              ? "before:absolute before:left-0.75 before:h-4 before:w-0.5 before:rounded-full before:bg-sidebar-foreground"
              : "hover:bg-sidebar-row-hover",
          )}
        />
      }
    >
      <ProjectMonogram
        text={projectMonogram(thread.title)}
        className={cn(
          "size-6 rounded-[25%] bg-sidebar",
          props.isActive
            ? "text-sidebar-foreground *:bg-sidebar-foreground/18"
            : "text-sidebar-foreground/80 *:bg-sidebar-foreground/10",
        )}
      />
      <SidebarPreviewBadge status={topStatus} className="absolute right-0.5 bottom-px" />
    </ThreadHoverCardTrigger>
  );
});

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
  isKeyboardHighlighted?: boolean;
  scrollIntoView: boolean;
  isRouteActive: boolean;
  resultId: string;
  resultIndex: number;
  searchMatch: EnvironmentThreadSearchMatch | null;
  searchQuery: string;
  /** The query `searchMatch` was found for, which lags `searchQuery` while a search runs. */
  searchMatchQuery?: string;
  onHighlight: (resultIndex: number) => void;
  onSelect: (thread: SidebarThreadSummary) => void;
  onContextMenu: (
    threadRef: ScopedThreadRef,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  onFileDropThreads: (threadRef: ScopedThreadRef, files: File[]) => void;
}) {
  const thread =
    useQuietThreadShell(scopeThreadRef(props.thread.environmentId, props.thread.id)) ??
    props.thread;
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
            providerEntryByInstanceId={props.providerEntryByInstanceId}
            branchMismatch={branchMismatch}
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
            onMouseMove={() => props.onHighlight(props.resultIndex)}
            // Focus stays in the search box, as for Enter. A focused result would lose focus as
            // the results close, and its recovery scrolls the list away from the opened thread.
            // dnd-kit ignores a prevented press, so the drag listener runs first.
            onPointerDown={(event) => {
              dragListeners?.onPointerDown?.(event);
              event.preventDefault();
            }}
            onClick={() => props.onSelect(props.thread)}
            onContextMenu={(event) => {
              event.preventDefault();
              props.onContextMenu(
                threadRef,
                { x: event.clientX, y: event.clientY },
                contextMenuSourceOf(event),
              );
            }}
            className={cn(
              "group/sidebar-row flex min-h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-1 text-left text-sm outline-none",
              props.isHighlighted || props.isRouteActive
                ? "bg-sidebar-row-active text-sidebar-foreground"
                : "text-sidebar-muted-foreground/75 hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
              // Show the focus ring only for keyboard navigation; keep the forced-colors outline for active selection.
              props.isKeyboardHighlighted && "ring-2 ring-inset ring-ring",
              props.isHighlighted &&
                "forced-colors:outline-solid forced-colors:outline-2 forced-colors:-outline-offset-2",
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
              dir={textDirection(thread.title)}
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
