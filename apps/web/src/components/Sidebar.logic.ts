import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  resolveThreadConnectionStatus,
  resolveThreadWorkingStartedAt,
} from "@t3tools/client-runtime/state/models";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import {
  planThreadDrop,
  planThreadGroupMove,
  resolveThreadDropTarget,
  threadDropItemId,
  threadDropMarkerId,
  type ThreadDropItem,
  type ThreadDropMarker,
  type ThreadDropSection,
} from "@t3tools/client-runtime/state/thread-drop";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  resolveThreadListStatus,
  type ThreadListStatusInput,
  waitsOnlyOnUserAction,
} from "@t3tools/client-runtime/state/thread-status";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { threadPullRequestSearchTerms } from "@t3tools/shared/threadPullRequests";
import * as React from "react";
import { type M, type Msg, mSource, msg } from "gt-react";
import type { MessageResolver } from "../i18n/messages";
import {
  isAtomCommandInterrupted,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { defaultAnimateLayoutChanges, type AnimateLayoutChanges } from "@dnd-kit/sortable";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { SidebarProjectSortOrder, SidebarThreadSortOrder } from "@t3tools/contracts/settings";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import {
  effectiveSnoozed,
  hasUnseenPermissionDenial,
  type ThreadSnoozeShell,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  getThreadSortTimestamp,
  pinOrderKeyBetween,
  toSortableTimestamp,
  type ThreadSortInput,
} from "@t3tools/client-runtime/state/thread-sort";
import type { SidebarThreadSummary, Thread } from "../types";
import { normalizeSearchText } from "../lib/utils";
import { isLatestRunSettled } from "../session-logic";
import { THREAD_STATUS_TEXT } from "@t3tools/client-runtime/state/thread-activity-announcement";
import { observeIntersection } from "../lib/observeIntersection";
import { deadlineAfter, deadlineStore, type ClockStore } from "@t3tools/client-runtime/clock";
import { useDeadlinePassed } from "../hooks/useDeadline";
import { legacyProjectCwdPreferenceKey } from "../uiStateStore";
import { isElectron } from "../env";
import { onDragEndInAnyWindow } from "../threadPopoutStore";
import { shouldShowThreadJumpHintsForModifiers } from "../keybindings";
import { isTerminalFocused, subscribeToTerminalFocusChanges } from "../lib/terminalFocus";
import { isPreviewFocused } from "../lib/previewFocus";
import { isModelPickerOpen, subscribeToModelPickerVisibility } from "../modelPickerVisibility";
import { shortcutModifierStore } from "../shortcutModifierState";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { isRightPanelOpen, selectActiveRightPanel, useRightPanelStore } from "../rightPanelStore";
import {
  isRecentThreadSwitcherOpen,
  subscribeToRecentThreadSwitcherOpen,
} from "./recentThreads/recentThreadVisitsStore";

export function shouldNavigateAfterThreadPark(input: {
  readonly threadKey: string;
  readonly currentThreadKey: string | null;
  readonly action: "settle" | "snooze";
  readonly now: string;
  readonly thread: (ThreadSnoozeShell & Pick<SidebarThreadSummary, "settledOverride">) | null;
}): boolean {
  return (
    input.threadKey === input.currentThreadKey &&
    input.thread !== null &&
    (input.action === "settle"
      ? input.thread.settledOverride === "settled"
      : effectiveSnoozed(input.thread, { now: input.now }))
  );
}

export const THREAD_JUMP_HINT_SHOW_DELAY_MS = 200;

export function resolveSidebarRowAccessibility(input: {
  readonly title: string;
  readonly statusLabel: string | null;
  readonly projectDisplayName: string | null;
  readonly isActive: boolean;
}): { readonly label: string; readonly current: "page" | undefined } {
  return {
    label: [input.title, input.statusLabel, input.projectDisplayName].filter(Boolean).join(", "),
    current: input.isActive ? "page" : undefined,
  };
}

// Each prewarm retains growing thread detail and a live subscription, multiplying heap and server load.
const SIDEBAR_ROW_SUBSCRIPTION_OVERSCAN_PX = 160;

export function useSidebarRowSubscriptionLease(isActive: boolean): {
  readonly leaseLiveStatus: boolean;
  readonly rowRef: (row: HTMLElement | null) => (() => void) | undefined;
} {
  const [isNearViewport, setIsNearViewport] = React.useState(isActive);
  if (isActive && !isNearViewport) setIsNearViewport(true);
  const canObserve = typeof IntersectionObserver !== "undefined";

  return {
    leaseLiveStatus: isActive || isNearViewport || !canObserve,
    rowRef: (row) => {
      if (row === null || isActive || !canObserve) return undefined;
      // The overscan has to apply to the sidebar's own scroller; a viewport-rooted
      // margin is still clipped by it.
      return observeIntersection(row, (entry) => setIsNearViewport(entry.isIntersecting), {
        root: row.closest('[data-slot="scroll-area-viewport"]'),
        rootMargin: `${SIDEBAR_ROW_SUBSCRIPTION_OVERSCAN_PX}px 0px`,
      });
    },
  };
}

const fileDragClears = new Set<(active: false) => void>();
let stopFileDragEnd: (() => void) | undefined;
function clearFileDrags() {
  stopFileDragEnd?.();
  const clears = [...fileDragClears];
  fileDragClears.clear();
  for (const clear of clears) clear(false);
}

/**
 * A file drag that ends outside every drop target (Escape, or a drop elsewhere)
 * sends no dragleave to the row it last entered, so dragend clears it.
 */
export function setFileDragActive(setActive: (active: boolean) => void, active: boolean) {
  setActive(active);
  if (typeof window === "undefined") return;
  if (!active) {
    if (fileDragClears.delete(setActive) && fileDragClears.size === 0) {
      stopFileDragEnd?.();
    }
    return;
  }
  if (fileDragClears.size === 0) stopFileDragEnd = onDragEndInAnyWindow(clearFileDrags);
  fileDragClears.add(setActive);
}

/**
 * A clock that advances exactly when a snooze wake time passes, so a woken
 * thread leaves the shelf on time without a per-second clock.
 */
export function useSnoozeWakeClock(
  threads: ReadonlyArray<{ readonly snoozedUntil?: string | null | undefined }>,
): number {
  const [clockMs, setClockMs] = React.useState(() => Date.now());
  const wakeTimes: number[] = [];
  let nextWakeAt: number | null = null;
  for (const thread of threads) {
    const wakeAt = thread.snoozedUntil == null ? Number.NaN : Date.parse(thread.snoozedUntil);
    if (!(wakeAt > clockMs)) continue;
    wakeTimes.push(wakeAt);
    if (nextWakeAt === null || wakeAt < nextWakeAt) nextWakeAt = wakeAt;
  }
  const woke = useDeadlinePassed(nextWakeAt);
  // Advancing to the latest wake that has passed skips every wake that elapsed
  // meanwhile, e.g. across a laptop sleep. Stepping one wake at a time would
  // re-render once per elapsed wake and hit React's limit.
  if (woke && nextWakeAt !== null) {
    let nextClockMs = nextWakeAt;
    for (const wakeAt of wakeTimes) {
      if (wakeAt > nextClockMs && deadlineStore(wakeAt).getSnapshot()) nextClockMs = wakeAt;
    }
    setClockMs(nextClockMs);
    return nextClockMs;
  }
  return clockMs;
}

// Live status that says the cwd is not a repository means the checkout was removed. A worktree
// thread of a project with tracked folders may sit in a plain task folder, which never is one.
export function withoutRemovedCheckout<
  T extends { readonly branch: string | null; readonly worktreePath: string | null },
>(
  thread: T,
  gitStatus: { readonly isRepo?: boolean | undefined } | null,
  project: { readonly trackedFolders?: ReadonlyArray<unknown> | undefined } | null,
): T {
  if (gitStatus?.isRepo !== false) return thread;
  if (thread.worktreePath !== null && (project?.trackedFolders?.length ?? 0) > 0) return thread;
  return { ...thread, branch: null, worktreePath: null };
}

export function useRetainedValue<T>(key: string | null, value: T | null): T | null {
  const [retained, setRetained] = React.useState<{
    readonly key: string;
    readonly value: T;
  } | null>(null);
  if (key !== null && value !== null && (retained?.key !== key || retained.value !== value)) {
    setRetained({ key, value });
  }
  if (value !== null) return value;
  return key !== null && retained?.key === key ? retained.value : null;
}

// Sortable owns drag transforms; replaying committed order would animate drops twice.
export const animateSidebarLayoutChanges: AnimateLayoutChanges = (args) =>
  args.isSorting ? defaultAnimateLayoutChanges(args) : false;

export {
  planThreadDrop as planSidebarThreadDrop,
  planThreadGroupMove as planSidebarGroupMove,
  resolveThreadDropTarget as resolveSidebarDropTarget,
  threadDropItemId as sidebarListItemId,
  threadDropMarkerId as sidebarMarkerId,
};
export type {
  ThreadDropItem as SidebarListItem,
  ThreadDropMarker as SidebarListMarker,
  ThreadDropSection as SidebarSection,
};

export type SidebarDropVerb = "pin" | "unpin" | "settle" | "unsettle" | "wake";

export function resolveSidebarDropVerb(
  from: ThreadDropSection,
  to: ThreadDropSection | null,
): SidebarDropVerb | null {
  if (to === null || to === from || to === "working" || to === "snoozed") return null;
  if (to === "pinned") return "pin";
  if (to === "settled") return "settle";
  if (from === "pinned") return "unpin";
  if (from === "settled") return "unsettle";
  return "wake";
}

export function resolveSidebarSweepKeys(
  orderedKeys: readonly string[],
  originKey: string,
  targetKey: string,
  canApply: (key: string) => boolean,
): string[] {
  const origin = orderedKeys.indexOf(originKey);
  const target = orderedKeys.indexOf(targetKey);
  if (origin === -1 || target === -1) return [];
  return orderedKeys.slice(Math.min(origin, target), Math.max(origin, target) + 1).filter(canApply);
}

export function sidebarThreadKeyAtY(list: HTMLElement, y: number): string | null {
  const viewport = list.closest('[data-slot="scroll-area-viewport"]')?.getBoundingClientRect();
  const visibleY = viewport ? Math.min(Math.max(y, viewport.top), viewport.bottom - 1) : y;
  let key: string | null = null;
  for (const row of list.querySelectorAll<HTMLElement>("li[data-thread-item]")) {
    if (key !== null && row.getBoundingClientRect().top > visibleY) break;
    key = row.dataset.threadItem ?? null;
  }
  return key;
}

export function resolveSidebarReorderableThreadKeys(input: {
  readonly threads: ReadonlyArray<Pick<SidebarThreadSummary, "environmentId" | "id">>;
  readonly serverConfigs: ReadonlySet<EnvironmentId>;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
}) {
  const connectedEnvironmentIds = new Set(input.connectedEnvironmentIds);
  const draggableThreadKeys = new Set<string>();

  for (const thread of input.threads) {
    // Config is cached for offline rendering, so its presence does not make a row writable.
    if (
      !connectedEnvironmentIds.has(thread.environmentId) ||
      !input.serverConfigs.has(thread.environmentId)
    ) {
      continue;
    }

    const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    draggableThreadKeys.add(threadKey);
  }

  return draggableThreadKeys;
}

export function applySidebarThreadDrop<
  T extends Pick<
    SidebarThreadSummary,
    | "pinnedAt"
    | "pinOrderKey"
    | "activeOrderKey"
    | "snoozedAt"
    | "snoozedUntil"
    | "settledAt"
    | "settledOverride"
    | "unsettledAt"
  >,
>(thread: T, section: "pinned" | "active" | "settled", now: string, orderKey?: string): T {
  const wasSettled = thread.settledOverride === "settled";
  const awake = { ...thread, snoozedAt: null, snoozedUntil: null };
  if (section === "settled") {
    return {
      ...awake,
      pinnedAt: null,
      pinOrderKey: null,
      activeOrderKey: null,
      settledOverride: "settled",
      settledAt: wasSettled ? (thread.settledAt ?? now) : now,
      unsettledAt: thread.activeOrderKey == null ? thread.unsettledAt : null,
    };
  }
  const resumed = wasSettled
    ? { ...awake, settledOverride: "active" as const, settledAt: null, unsettledAt: now }
    : awake;
  return {
    ...resumed,
    pinnedAt: section === "pinned" ? (thread.pinnedAt ?? now) : null,
    pinOrderKey: section === "pinned" ? (orderKey ?? thread.pinOrderKey) : null,
    ...(section === "active" && orderKey !== undefined ? { activeOrderKey: orderKey } : {}),
  };
}

type SidebarProject = {
  id: string;
  title: string;
  createdAt?: string | undefined;
  updatedAt?: string | undefined;
};

type ScopedSidebarProject = SidebarProject & {
  environmentId: string;
};

type ScopedSidebarThread = ThreadSortInput & {
  environmentId: string;
  projectId: string;
  archivedAt: string | null;
};

type ThreadTraversalDirection = "previous" | "next";

/** Exclude only successful deletions from shared-worktree checks. */
export async function deleteSelectedThreadEntries<
  TEntry extends { readonly threadKey: string },
>(input: {
  entries: readonly TEntry[];
  delete: (
    entry: TEntry,
    deletedThreadKeys: ReadonlySet<string>,
  ) => Promise<AtomCommandResult<unknown, unknown> | null>;
}) {
  const deletedThreadKeys = new Set<string>();
  let firstFailure: AsyncResult.Failure<unknown, unknown> | null = null;

  for (const entry of input.entries) {
    const result = await input.delete(entry, deletedThreadKeys);
    if (result === null) continue;
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) break;
      firstFailure ??= result;
      continue;
    }
    deletedThreadKeys.add(entry.threadKey);
  }

  return { deletedThreadKeys, firstFailure };
}

export function buildBulkTitleRegenerationContextMenuItem(
  input: {
    supportedCount: number;
    actionableCount: number;
  },
  m: M,
): ContextMenuItem<"regenerate-title"> | null {
  if (input.supportedCount === 0) return null;
  if (input.actionableCount === 0) {
    return {
      id: "regenerate-title",
      label: m(msg`Regenerating… (${{ count: input.supportedCount }})`),
      disabled: true,
    };
  }
  return {
    id: "regenerate-title",
    label: m(msg`Regenerate titles (${{ count: input.actionableCount }})`),
  };
}

export function buildBulkUnpinContextMenuItem(
  input: {
    pinnedCount: number;
  },
  m: M,
): ContextMenuItem<"unpin"> | null {
  if (input.pinnedCount === 0) return null;
  return { id: "unpin", label: m(msg`Unpin (${{ count: input.pinnedCount }})`) };
}

export interface ThreadStatusPill {
  /** A `msg()` message; render it through `useMessages()`. */
  label: string | Msg;
  colorClass: string;
  dotClass: string;
  pulse: boolean;
}

type ThreadStatusInput = Pick<
  SidebarThreadSummary,
  | "hasActionableProposedPlan"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "interactionMode"
  | "latestRun"
  | "runtime"
  | "blockedOnThreadWait"
  | "connectionPhase"
  | "remoteWorking"
> & {
  lastVisitedAt?: string | null | undefined;
  pendingBackgroundTasks?: SidebarThreadSummary["pendingBackgroundTasks"] | undefined;
  source?:
    | Pick<
        SidebarThreadSummary["source"],
        "pendingRuntimeRequest" | "latestRunQuiet" | "lastResultAt" | "latestRunPermissionDenied"
      >
    | undefined;
};

// Read at event time: subscribing Sidebar to terminal or modifier state re-renders every row.
export function threadShortcutContext(routeThreadRef: ScopedThreadRef | null) {
  return {
    terminalFocus: isTerminalFocused(),
    terminalOpen:
      routeThreadRef !== null &&
      selectThreadTerminalUiState(
        useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
        routeThreadRef,
      ).terminalOpen,
    previewFocus: isPreviewFocused(),
    previewOpen:
      selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, routeThreadRef) ===
      "preview",
    rightPanelOpen: isRightPanelOpen(routeThreadRef),
    modelPickerOpen: isModelPickerOpen(),
    isWeb: !isElectron,
    isDesktop: isElectron,
  };
}

/** Whether the current modifier combination, including none, has been held unchanged for `delayMs`. */
function createModifierHoldStore(delayMs: number): ClockStore<boolean> {
  const listeners = new Set<() => void>();
  let held = false;
  let stopDeadline = () => {};
  let stopModifiers: (() => void) | null = null;

  const setHeld = (next: boolean) => {
    if (held === next) return;
    held = next;
    for (const listener of listeners) listener();
  };
  const onModifiersChange = () => {
    stopDeadline();
    const deadline = deadlineStore(deadlineAfter(delayMs));
    stopDeadline = deadline.subscribe(() => setHeld(true));
    // A deadline another subscriber already passed never notifies a late joiner.
    setHeld(deadline.getSnapshot());
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      if (stopModifiers === null) {
        stopModifiers = shortcutModifierStore.subscribe(onModifiersChange);
        onModifiersChange();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        stopModifiers?.();
        stopModifiers = null;
        stopDeadline();
        stopDeadline = () => {};
        held = false;
      };
    },
    getSnapshot: () => held,
  };
}

const threadJumpModifierHold = createModifierHoldStore(THREAD_JUMP_HINT_SHOW_DELAY_MS);

function subscribeToThreadJumpHintInputs(listener: () => void): () => void {
  const unsubscribeHold = threadJumpModifierHold.subscribe(listener);
  // The snapshot reads the modifiers; the hold stays silent when it is true across a change.
  const unsubscribeModifiers = shortcutModifierStore.subscribe(listener);
  const unsubscribeFocus = subscribeToTerminalFocusChanges(listener);
  const unsubscribeTerminals = useTerminalUiStateStore.subscribe(listener);
  const unsubscribeRightPanels = useRightPanelStore.subscribe(listener);
  const unsubscribeModelPicker = subscribeToModelPickerVisibility(listener);
  const unsubscribeSwitcher = subscribeToRecentThreadSwitcherOpen(listener);
  return () => {
    unsubscribeHold();
    unsubscribeModifiers();
    unsubscribeFocus();
    unsubscribeTerminals();
    unsubscribeRightPanels();
    unsubscribeModelPicker();
    unsubscribeSwitcher();
  };
}

/**
 * Thread jump hints appear once the jump modifier has been held for a moment,
 * so a quick shortcut never flashes them, and hide as soon as it is released or
 * the recent threads switcher opens.
 * The snapshot is the visibility itself, so a quick shortcut never re-renders the caller.
 */
export function useThreadJumpHintsVisible(
  keybindings: ResolvedKeybindingsConfig,
  routeThreadRef: ScopedThreadRef | null,
): boolean {
  return React.useSyncExternalStore(
    subscribeToThreadJumpHintInputs,
    () =>
      threadJumpModifierHold.getSnapshot() &&
      !isRecentThreadSwitcherOpen() &&
      shouldShowThreadJumpHintsForModifiers(shortcutModifierStore.getSnapshot(), keybindings, {
        platform: navigator.platform,
        context: threadShortcutContext(routeThreadRef),
      }),
  );
}

export function resolveThreadLastVisitedAt(
  serverLastVisitedAt: string | null | undefined,
  localLastVisitedAt: string | undefined,
): string | undefined {
  // Server visits override local watermarks, including mark-unread rewinds; use local values only on older
  // servers.
  if (serverLastVisitedAt === undefined) return localLastVisitedAt;
  return serverLastVisitedAt ?? undefined;
}

// Suppress trailing double-click navigation; keyboard and synthetic clicks use detail 0.
export function isTrailingDoubleClick(detail: number): boolean {
  return detail > 1;
}

function nodeClosest(node: object | null, selector: string): unknown {
  if (node === null || !("closest" in node) || typeof node.closest !== "function") return null;
  return node.closest(selector);
}

export function isSidebarNestedLinkClick(target: EventTarget | null): boolean {
  if (target == null || typeof target !== "object") return false;
  if (nodeClosest(target, "a[href]") !== null) return true;
  const parent =
    "parentElement" in target &&
    target.parentElement !== null &&
    typeof target.parentElement === "object"
      ? target.parentElement
      : null;
  return nodeClosest(parent, "a[href]") !== null;
}

/** An environment filter restricts automatic targets to the visible groups. */
export function shouldCreateNewThreadInCurrentProject(
  hasEnvironmentFilter: boolean,
  openProjectGroupCount: number,
  projectGroupCount: number,
): boolean {
  return !hasEnvironmentFilter && (openProjectGroupCount === 1 || projectGroupCount === 0);
}

/**
 * A sidebar filtered to one project already says where the next thread belongs,
 * so New skips the picker there. A project grouped across environments keeps the
 * viewed thread's environment when that thread belongs to the group.
 */
export function resolveScopedNewThreadProjectRef<
  TRef extends { readonly environmentId: string; readonly projectId: string },
>(input: {
  shiftKey: boolean;
  scopedProjectGroups: readonly {
    readonly environmentId: string;
    readonly id: string;
    readonly memberProjectRefs: readonly TRef[];
  }[];
  viewed: { readonly environmentId: string; readonly projectId: string } | null | undefined;
}): TRef | null {
  const [group, ...otherGroups] = input.scopedProjectGroups;
  if (input.shiftKey || !group || otherGroups.length > 0) return null;
  const memberAt = (environmentId: string, projectId: string) =>
    group.memberProjectRefs.find(
      (ref) => ref.environmentId === environmentId && ref.projectId === projectId,
    );
  return (
    (input.viewed && memberAt(input.viewed.environmentId, input.viewed.projectId)) ??
    memberAt(group.environmentId, group.id) ??
    null
  );
}

export function orderItemsByPreferredIds<TItem, TId>(input: {
  items: readonly TItem[];
  preferredIds: readonly TId[];
  getId: (item: TItem) => TId;
  getPreferenceIds?: (item: TItem) => readonly TId[];
}): TItem[] {
  const { getId, getPreferenceIds, items, preferredIds } = input;
  if (preferredIds.length === 0) {
    return [...items];
  }

  const indexesByPreferenceId = new Map<TId, number[]>();
  for (const [index, item] of items.entries()) {
    const preferenceIds = getPreferenceIds?.(item) ?? [getId(item)];
    for (const preferenceId of new Set(preferenceIds)) {
      const indexes = indexesByPreferenceId.get(preferenceId);
      if (indexes) {
        indexes.push(index);
      } else {
        indexesByPreferenceId.set(preferenceId, [index]);
      }
    }
  }

  const emittedIndexes = new Set<number>();
  const ordered = preferredIds.flatMap((id) => {
    const index = indexesByPreferenceId
      .get(id)
      ?.find((candidate) => !emittedIndexes.has(candidate));
    if (index === undefined) {
      return [];
    }
    emittedIndexes.add(index);
    return [items[index]!];
  });
  const remaining = items.filter((_, index) => !emittedIndexes.has(index));
  return [...ordered, ...remaining];
}

export function resolveAdjacentThreadId<T>(input: {
  threadIds: readonly T[];
  currentThreadId: T | null;
  direction: ThreadTraversalDirection;
}): T | null {
  const { currentThreadId, direction, threadIds } = input;

  const currentIndex = currentThreadId === null ? -1 : threadIds.indexOf(currentThreadId);
  if (currentIndex === -1) {
    return direction === "previous" ? (threadIds.at(-1) ?? null) : (threadIds[0] ?? null);
  }

  if (threadIds.length === 1) return null;
  const step = direction === "previous" ? -1 : 1;
  return threadIds[(currentIndex + step + threadIds.length) % threadIds.length] ?? null;
}

/** What the window title says the open thread is doing, in the words its announcer uses. */
export function resolveWindowTitleThreadStatus(
  thread: ThreadListStatusInput,
  resolve: MessageResolver = mSource,
): string | null {
  // A guest waiting doesn't hide that the agent is still working.
  switch (resolveThreadListStatus({ ...thread, pendingGuestMessageCount: 0 })) {
    case "approval":
      return resolve(THREAD_STATUS_TEXT.approval);
    case "input":
    case "action":
      return resolve(THREAD_STATUS_TEXT.input);
    case "preparing":
    case "working":
      return resolve(THREAD_STATUS_TEXT.working);
    case "waiting":
      // Waiting on a child thread is still this turn, so it must not read as finished.
      return thread.runtime?.status === "running" ? resolve(THREAD_STATUS_TEXT.working) : null;
    default:
      return null;
  }
}

export { resolveProjectFolderDot as resolveSidebarFolderDot } from "@t3tools/client-runtime/state/thread-list";

/**
 * Keys the old per-project sidebar saved folder open state under, most
 * specific first, for `resolveProjectExpanded`. Boring folders read and write
 * the same keys, so a legacy user's closed folders stay closed after regrouping.
 */
export function sidebarFolderExpansionKeys(group: {
  readonly projectKey: string;
  readonly memberProjects: ReadonlyArray<{
    readonly physicalProjectKey: string;
    readonly workspaceRoot: string;
  }>;
}): string[] {
  return [
    group.projectKey,
    ...group.memberProjects.map((member) => member.physicalProjectKey),
    ...group.memberProjects.map((member) => legacyProjectCwdPreferenceKey(member.workspaceRoot)),
  ];
}

/**
 * Boring sidebar folders. Folders follow `groups` order and threads keep their
 * input order. A project with no threads gets a folder only when `keepEmpty` says so.
 * A thread whose project is in no group has no folder and is left out.
 */
export function groupSidebarThreadsByProject<
  TGroup extends {
    readonly memberProjectRefs: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly projectId: string;
    }>;
  },
  TThread extends Pick<SidebarThreadSummary, "environmentId" | "projectId">,
>(
  groups: readonly TGroup[],
  threads: readonly TThread[],
  keepEmpty: (group: TGroup) => boolean,
): Array<{ group: TGroup; threads: TThread[] }> {
  const folders = groups.map((group) => ({ group, threads: [] as TThread[] }));
  const folderByProject = new Map<string, (typeof folders)[number]>();
  for (const folder of folders) {
    for (const ref of folder.group.memberProjectRefs) {
      folderByProject.set(`${ref.environmentId}:${ref.projectId}`, folder);
    }
  }
  for (const thread of threads) {
    folderByProject.get(`${thread.environmentId}:${thread.projectId}`)?.threads.push(thread);
  }
  return folders.filter((folder) => folder.threads.length > 0 || keepEmpty(folder.group));
}

export type SidebarTopStatusKind =
  | "approval"
  | "done"
  | "failed"
  | "limited"
  | "input"
  | "request"
  | "waiting"
  | "woke"
  | "working";

export { pinOrderKeyBetween };
export { sortPinnedThreadsByOrderKey as sortPinnedThreadsForSidebar } from "@t3tools/client-runtime/state/thread-sort";

export function pullRequestMatchesSearchQuery(
  pullRequest: Parameters<typeof threadPullRequestSearchTerms>[0],
  query: string,
): boolean {
  const normalizedQuery = normalizeSearchText(query);
  if (normalizedQuery.length === 0) return false;
  const haystack = normalizeSearchText(threadPullRequestSearchTerms(pullRequest).join(" "));
  return normalizedQuery.split(" ").every((token) => haystack.includes(token));
}

export const ADD_PROJECT_SCOPE_ITEM_VALUE = "add-project";

interface SidebarProjectScopeMenuState {
  readonly open: boolean;
  readonly query: string;
}

type SidebarProjectScopeMenuAction =
  | { readonly type: "query-changed"; readonly query: string }
  | { readonly type: "open-changed"; readonly open: boolean }
  | { readonly type: "project-settings-opened" };

export function reduceSidebarProjectScopeMenuState(
  state: SidebarProjectScopeMenuState,
  action: SidebarProjectScopeMenuAction,
): SidebarProjectScopeMenuState {
  switch (action.type) {
    case "query-changed":
      return { ...state, query: action.query };
    case "open-changed":
      return { open: action.open, query: "" };
    case "project-settings-opened":
      return { open: false, query: "" };
  }
}

export function resolveWorkingStartedAt(
  thread: Pick<SidebarThreadSummary, "goal" | "latestRun" | "runtime">,
): string | null {
  return resolveThreadWorkingStartedAt(thread);
}

export function resolveThreadStatusPill(input: {
  thread: ThreadStatusInput;
  goal?: boolean | undefined;
}): ThreadStatusPill | null {
  const { thread, goal } = input;

  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return {
      label: msg("Pending Approval"),
      colorClass: "text-amber-600 dark:text-amber-300/90",
      dotClass: "bg-amber-500 dark:bg-amber-300/90",
      pulse: false,
    };
  }

  const needsYou = {
    label: msg("Needs you"),
    colorClass: "text-indigo-600 dark:text-indigo-300/90",
    dotClass: "bg-indigo-500 dark:bg-indigo-300/90",
    pulse: false,
  };
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return waitsOnlyOnUserAction(thread) ? needsYou : { ...needsYou, label: msg("Awaiting Input") };
  }

  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return {
      label: msg("Guest Request"),
      colorClass: "text-guest-foreground",
      dotClass: "bg-guest",
      pulse: false,
    };
  }

  const connectionStatus = resolveThreadConnectionStatus(thread);
  if (connectionStatus !== null) {
    return {
      label:
        connectionStatus === "connecting"
          ? msg("Connecting")
          : connectionStatus === "reconnecting"
            ? msg("Reconnecting")
            : msg("Offline"),
      colorClass: "text-sidebar-muted-foreground",
      dotClass: "bg-sidebar-muted-foreground",
      pulse: false,
    };
  }

  const status = resolveThreadListRowStatus(thread);
  if (status === "preparing" || status === "working") {
    return {
      label:
        status === "preparing"
          ? msg("Setting up")
          : goal === true
            ? msg({ context: "thread status: working on a goal" })`Goal`
            : msg("Working"),
      colorClass: "text-sky-600 dark:text-sky-300/80",
      dotClass: "bg-sky-500 dark:bg-sky-300/80",
      pulse: true,
    };
  }

  if (status === "limited") {
    return {
      label: msg({ context: "thread status: usage limited" })`Limited`,
      colorClass: "text-warning-foreground",
      dotClass: "bg-warning",
      pulse: false,
    };
  }

  const waiting = {
    label: msg("Waiting"),
    colorClass: "text-sidebar-muted-foreground",
    dotClass: "bg-sidebar-muted-foreground",
    pulse: false,
  };
  if (status === "waiting") return waiting;

  if (status === "failed") {
    return {
      label: msg("Failed"),
      colorClass: "text-red-600 dark:text-red-300/90",
      dotClass: "bg-red-500 dark:bg-red-300/90",
      pulse: false,
    };
  }

  if (hasUnseenPermissionDenial(thread)) return needsYou;

  if (backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])) return waiting;

  const hasPlanReadyPrompt =
    !thread.hasPendingUserInput &&
    thread.interactionMode === "plan" &&
    isLatestRunSettled(thread.latestRun, thread.runtime) &&
    thread.hasActionableProposedPlan;
  if (hasPlanReadyPrompt) {
    return {
      label: msg("Plan Ready"),
      colorClass: "text-violet-600 dark:text-violet-300/90",
      dotClass: "bg-violet-500 dark:bg-violet-300/90",
      pulse: false,
    };
  }

  if (hasUnseenCompletion(thread)) {
    return {
      label: msg("Completed"),
      colorClass: "text-emerald-600 dark:text-emerald-300/90",
      dotClass: "bg-emerald-500 dark:bg-emerald-300/90",
      pulse: false,
    };
  }

  return null;
}

export function getFallbackThreadIdAfterDelete<
  T extends Pick<
    Thread,
    "id" | "projectId" | "createdAt" | "updatedAt" | "settledOverride" | "lineage"
  > &
    ThreadSortInput &
    ThreadSnoozeShell &
    Pick<Thread, "environmentId">,
>(input: {
  threads: readonly T[];
  deletedThreadId: T["id"];
  sortOrder: SidebarThreadSortOrder;
  now: string;
  deletedThreadIds?: ReadonlySet<T["id"]>;
  delegatedUnderParent: ReadonlySet<string>;
}): T["id"] | null {
  const { deletedThreadId, deletedThreadIds, sortOrder, now, threads, delegatedUnderParent } =
    input;
  const deletedThread = threads.find((thread) => thread.id === deletedThreadId);
  if (!deletedThread) {
    return null;
  }

  return (
    newestThread(
      threads.filter(
        (thread) =>
          thread.projectId === deletedThread.projectId &&
          thread.id !== deletedThreadId &&
          !deletedThreadIds?.has(thread.id) &&
          thread.settledOverride !== "settled" &&
          !effectiveSnoozed(thread, { now }) &&
          !isShownUnderParent(
            { environmentId: thread.environmentId, threadId: thread.id },
            thread.lineage,
            delegatedUnderParent,
          ),
      ),
      sortOrder,
    )?.id ?? null
  );
}

function newestThread<T extends ThreadSortInput & { readonly id: string }>(
  threads: readonly T[],
  sortOrder: SidebarThreadSortOrder,
): T | undefined {
  let best: T | undefined;
  let latest = Number.NEGATIVE_INFINITY;
  for (const thread of threads) {
    const timestamp = getThreadSortTimestamp(thread, sortOrder);
    if (!best || timestamp > latest || (timestamp === latest && thread.id > best.id)) {
      best = thread;
      latest = timestamp;
    }
  }
  return best;
}

function getProjectSortTimestamp(
  project: SidebarProject,
  projectThreads: readonly ThreadSortInput[],
  sortOrder: Exclude<SidebarProjectSortOrder, "manual">,
): number {
  if (projectThreads.length > 0) {
    return projectThreads.reduce(
      (latest, thread) => Math.max(latest, getThreadSortTimestamp(thread, sortOrder)),
      Number.NEGATIVE_INFINITY,
    );
  }

  if (sortOrder === "created_at") {
    return toSortableTimestamp(project.createdAt) ?? Number.NEGATIVE_INFINITY;
  }
  return toSortableTimestamp(project.updatedAt ?? project.createdAt) ?? Number.NEGATIVE_INFINITY;
}

function sortProjectsByActivity<TProject extends SidebarProject>(
  projects: readonly TProject[],
  sortOrder: Exclude<SidebarProjectSortOrder, "manual">,
  getProjectThreads: (project: TProject) => readonly ThreadSortInput[],
  compareTies: (left: TProject, right: TProject) => number,
): TProject[] {
  // Project timestamps scan all threads; compute once per project instead of per comparison.
  return projects
    .map((project) => ({
      project,
      timestamp: getProjectSortTimestamp(project, getProjectThreads(project), sortOrder),
    }))
    .sort((left, right) => {
      const byTimestamp =
        right.timestamp === left.timestamp ? 0 : right.timestamp > left.timestamp ? 1 : -1;
      return byTimestamp || compareTies(left.project, right.project);
    })
    .map(({ project }) => project);
}

export function sortScopedProjectsForSidebar<
  TProject extends ScopedSidebarProject,
  TThread extends ScopedSidebarThread,
>(
  projects: readonly TProject[],
  threads: readonly TThread[],
  sortOrder: SidebarProjectSortOrder,
): TProject[] {
  if (projects.length < 2 || sortOrder === "manual") return [...projects];
  const scopedKey = (environmentId: string, projectId: string) =>
    `${environmentId}\u0000${projectId}`;
  const threadsByProject = new Map<string, TThread[]>();
  for (const thread of threads) {
    if (thread.archivedAt !== null) {
      continue;
    }
    const key = scopedKey(thread.environmentId, thread.projectId);
    const existing = threadsByProject.get(key) ?? [];
    existing.push(thread);
    threadsByProject.set(key, existing);
  }

  return sortProjectsByActivity(
    projects,
    sortOrder,
    (project) => threadsByProject.get(scopedKey(project.environmentId, project.id)) ?? [],
    (left, right) =>
      left.title.localeCompare(right.title) ||
      left.environmentId.localeCompare(right.environmentId) ||
      left.id.localeCompare(right.id),
  );
}
