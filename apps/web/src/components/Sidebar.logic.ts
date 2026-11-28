import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { resolveThreadWorkingStartedAt } from "@t3tools/client-runtime/state/models";
import { isSpawnedChildLineage } from "@t3tools/client-runtime/state/thread-relationships";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { threadPullRequestSearchTerms } from "@t3tools/shared/threadPullRequests";
import * as React from "react";
import {
  isAtomCommandInterrupted,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { ClientRect } from "@dnd-kit/core";
import {
  defaultAnimateLayoutChanges,
  type AnimateLayoutChanges,
  type SortingStrategy,
} from "@dnd-kit/sortable";
import {
  threadSearchMatchKey,
  threadSearchSubject,
  type ThreadSearchShell,
} from "@t3tools/client-runtime/state/thread-search";
import { foldSearchQuery, rankSearchItems, scoreThreadSearch } from "@t3tools/shared/paletteSearch";
import {
  type ContextMenuItem,
  type EnvironmentId,
  type PluginRunPairState,
  type PluginRunRole,
  type ResolvedKeybindingsConfig,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import type { SidebarProjectSortOrder, SidebarThreadSortOrder } from "@t3tools/contracts/settings";
import type { AsyncResult } from "effect/reactivity";
import {
  effectiveSnoozed,
  hasUnseenRunFailure,
  type ThreadSnoozeShell,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  getThreadSortTimestamp,
  planPinnedReorder,
  sortThreads,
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
import { shouldShowThreadJumpHintsForModifiers } from "../keybindings";
import { isTerminalFocused, subscribeToTerminalFocusChanges } from "../lib/terminalFocus";
import { isPreviewFocused } from "../lib/previewFocus";
import { isModelPickerOpen, subscribeToModelPickerVisibility } from "../modelPickerVisibility";
import { shortcutModifierStore } from "../shortcutModifierState";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { selectActiveRightPanel, useRightPanelStore } from "../rightPanelStore";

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
function clearFileDrags() {
  const clears = [...fileDragClears];
  fileDragClears.clear();
  for (const clear of clears) clear(false);
}

/**
 * A file drag that ends outside every drop target (Escape, or a drop elsewhere)
 * sends no dragleave to the row it last entered, so the window's dragend clears it.
 */
export function setFileDragActive(setActive: (active: boolean) => void, active: boolean) {
  setActive(active);
  if (typeof window === "undefined") return;
  if (!active) {
    if (fileDragClears.delete(setActive) && fileDragClears.size === 0) {
      window.removeEventListener("dragend", clearFileDrags);
    }
    return;
  }
  if (fileDragClears.size === 0) window.addEventListener("dragend", clearFileDrags, { once: true });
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

// Live status that says the cwd is not a repository means the checkout was removed.
export function withoutRemovedCheckout<
  T extends { readonly branch: string | null; readonly worktreePath: string | null },
>(thread: T, gitStatus: { readonly isRepo?: boolean | undefined } | null): T {
  return gitStatus?.isRepo === false ? { ...thread, branch: null, worktreePath: null } : thread;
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

// Snoozed rows cannot accept drops without a wake time. Working rows only drag out as chat context.

export type SidebarSection = "pinned" | "active" | "working" | "snoozed" | "settled";

export function resolveSidebarThreadSection(input: {
  readonly snoozed: boolean;
  readonly settled: boolean;
  readonly pinned: boolean;
}): SidebarSection {
  if (input.snoozed) return "snoozed";
  if (input.settled) return "settled";
  if (input.pinned) return "pinned";
  return "active";
}

/** A chat waiting on the user stays in the inbox even while its run is going. */
export function resolveInboxShelf(input: {
  readonly workingShelfEnabled: boolean;
  readonly working: boolean;
  readonly hasOpenDecision: boolean;
}): "working" | "active" {
  return input.workingShelfEnabled && input.working && !input.hasOpenDecision
    ? "working"
    : "active";
}

const SIDEBAR_MARKER_PREFIX = "sidebar-marker-";

export type SidebarListMarker =
  | "pinned-header"
  | "active-placeholder"
  | "settled-placeholder"
  | "pinned-divider"
  | "needs-you-header"
  | "working-header"
  | "snoozed-header"
  | "settled-header";

export function sidebarMarkerId(marker: SidebarListMarker): string {
  return `${SIDEBAR_MARKER_PREFIX}${marker}`;
}

export type SidebarListItem =
  | { readonly kind: "thread"; readonly key: string; readonly section: SidebarSection }
  | { readonly kind: "marker"; readonly marker: SidebarListMarker };

export function sidebarListItemId(item: SidebarListItem): string {
  return item.kind === "thread" ? item.key : sidebarMarkerId(item.marker);
}

type SidebarKeyedItem =
  | {
      readonly kind: "thread" | "initiative-row" | "needs-you-row";
      readonly key: string;
      readonly section: SidebarSection;
    }
  | { readonly kind: "marker"; readonly marker: SidebarListMarker }
  | { readonly kind: "initiative-header"; readonly groupKey: string }
  | { readonly kind: "spawned-child"; readonly key: string }
  | { readonly kind: "run-group"; readonly groupKey: string }
  | { readonly kind: "folded-group"; readonly groupKey: string; readonly expanded: boolean }
  | { readonly kind: "needs-you-header" };

/** The kind is part of the key: one thread can render as a standalone row and as an initiative member. */
export function sidebarListItemsKey(items: readonly SidebarKeyedItem[]): string {
  return items
    .map((item) => {
      switch (item.kind) {
        case "thread":
        case "initiative-row":
        case "needs-you-row":
          return `${item.kind}:${item.section}:${item.key}`;
        case "marker":
          return `marker:${item.marker}`;
        case "initiative-header":
        case "run-group":
          return `${item.kind}:${item.groupKey}`;
        case "folded-group":
          return `${item.kind}:${item.groupKey}:${item.expanded}`;
        case "spawned-child":
          return `${item.kind}:${item.key}`;
        case "needs-you-header":
          return item.kind;
      }
    })
    .join("\n");
}

function sectionAtSidebarSlot(items: readonly SidebarListItem[], index: number): SidebarSection {
  let section: SidebarSection = "pinned";
  for (let i = 0; i < index && i < items.length; i += 1) {
    const item = items[i]!;
    if (item.kind !== "marker") continue;
    if (item.marker === "pinned-divider") section = "active";
    else if (item.marker === "working-header") section = "working";
    else if (item.marker === "snoozed-header") section = "snoozed";
    else if (item.marker === "settled-header") section = "settled";
  }
  return section;
}

type SidebarDropTarget = {
  readonly section: "pinned" | "active" | "settled";
  readonly pinnedOrder: readonly string[];
  readonly activeOrder: readonly string[];
};

export function resolveSidebarDropTarget(
  items: readonly SidebarListItem[],
  activeKey: string,
  overId: string,
): SidebarDropTarget | null {
  const activeIndex = items.findIndex((item) => sidebarListItemId(item) === activeKey);
  const overIndex = items.findIndex((item) => sidebarListItemId(item) === overId);
  if (activeIndex === -1 || overIndex === -1 || items[activeIndex]?.kind !== "thread") return null;
  const moved = items.filter((_, index) => index !== activeIndex);
  moved.splice(overIndex, 0, items[activeIndex]!);
  const section = sectionAtSidebarSlot(moved, overIndex);
  if (section === "working" || section === "snoozed") return null;
  const pinnedOrder: string[] = [];
  const activeOrder: string[] = [];
  let currentSection: SidebarSection = "pinned";
  for (const item of moved) {
    if (item.kind === "marker") {
      if (item.marker === "pinned-divider") currentSection = "active";
      else if (
        item.marker === "working-header" ||
        item.marker === "snoozed-header" ||
        item.marker === "settled-header"
      )
        break;
    } else if (currentSection === "pinned") pinnedOrder.push(item.key);
    else activeOrder.push(item.key);
  }
  return { section, pinnedOrder, activeOrder };
}

type SidebarThreadDropPlan =
  | { readonly kind: "none" }
  | {
      readonly kind: "reorder-pinned";
      readonly order: readonly string[];
      readonly assignments: ReadonlyArray<{ readonly id: string; readonly orderKey: string }>;
    }
  | {
      readonly kind: "pin";
      readonly order: readonly string[];
      readonly orderKey: string | undefined;
      readonly extraAssignments: ReadonlyArray<{ readonly id: string; readonly orderKey: string }>;
    }
  | {
      readonly kind: "move-active";
      readonly order: readonly string[] | null;
      readonly assignments: ReadonlyArray<{ readonly id: string; readonly orderKey: string }>;
      readonly unpin: boolean;
      readonly unsettle: boolean;
      readonly unsnooze: boolean;
    }
  | { readonly kind: "settle" };

export type SidebarDropVerb = "pin" | "unpin" | "settle" | "unsettle" | "wake";

export function resolveSidebarDropVerb(
  from: SidebarSection,
  to: SidebarSection | null,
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
  readonly serverConfigs: ReadonlyMap<EnvironmentId, Pick<EnvironmentServerConfig, "environment">>;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
}) {
  const connectedEnvironmentIds = new Set(input.connectedEnvironmentIds);
  const draggableThreadKeys = new Set<string>();
  const activeReorderableThreadKeys = new Set<string>();

  for (const thread of input.threads) {
    // Config is cached for offline rendering, so its presence does not make a row writable.
    if (
      !connectedEnvironmentIds.has(thread.environmentId) ||
      !input.serverConfigs.has(thread.environmentId)
    ) {
      continue;
    }

    const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    activeReorderableThreadKeys.add(threadKey);
    draggableThreadKeys.add(threadKey);
  }

  return { draggableThreadKeys, activeReorderableThreadKeys };
}

export function planSidebarThreadDrop(input: {
  readonly activeKey: string;
  readonly activeSection: SidebarSection;
  readonly activePinned?: boolean;
  readonly activeSettled?: boolean;
  readonly supportsSettlement?: boolean;
  readonly target: SidebarDropTarget;
  readonly pinnedOrder: readonly string[];
  readonly pinnedKeysById: ReadonlyMap<string, string | null | undefined>;
  readonly reorderableKeys?: ReadonlySet<string>;
  readonly activeOrder: readonly string[];
  readonly activeKeysById: ReadonlyMap<string, string | null | undefined>;
  readonly activeReorderableKeys?: ReadonlySet<string>;
  readonly activeTimeOrdered?: boolean;
}): SidebarThreadDropPlan {
  const {
    activeKey,
    activeSection,
    activePinned = activeSection === "pinned",
    activeSettled = activeSection === "settled",
    target,
    pinnedOrder,
    pinnedKeysById,
    reorderableKeys,
    activeOrder,
    activeKeysById,
    activeReorderableKeys,
  } = input;
  if (activeSection === "working") return { kind: "none" };
  if (input.supportsSettlement === false && (target.section === "settled" || activeSettled)) {
    return { kind: "none" };
  }
  const arrange = (
    order: readonly string[],
    keysById: ReadonlyMap<string, string | null | undefined>,
    writable: ReadonlySet<string> | undefined,
  ) => {
    if (!writable) return planPinnedReorder({ orderedIds: order, keysById, movedId: activeKey });
    if (!writable.has(activeKey)) return null;
    const assignments = planPinnedReorder({
      orderedIds: order.filter((key) => writable.has(key) || keysById.get(key) != null),
      keysById,
      movedId: activeKey,
    });
    if (assignments.some(({ id }) => !writable.has(id))) return null;

    // Keyless Active rows sort before keyed rows; keyless Pinned rows sort after them.
    // Materializing any row across a frozen keyless boundary cannot persist that position.
    const assignedIds = new Set(assignments.map(({ id }) => id));
    let hasFrozenKeylessBefore = false;
    let hasAssignedBefore = false;
    for (const id of order) {
      const isFrozenKeyless = !writable.has(id) && keysById.get(id) == null;
      const isAssigned = assignedIds.has(id);
      if (
        (target.section === "active" && isFrozenKeyless && hasAssignedBefore) ||
        (target.section === "pinned" && isAssigned && hasFrozenKeylessBefore)
      ) {
        return null;
      }

      hasFrozenKeylessBefore ||= isFrozenKeyless;
      hasAssignedBefore ||= isAssigned;
    }

    return assignments;
  };
  switch (target.section) {
    case "active": {
      if (input.activeTimeOrdered) {
        return activeSection === "active"
          ? { kind: "none" }
          : {
              kind: "move-active",
              order: null,
              assignments: [],
              unpin: activePinned,
              unsettle: activeSettled,
              unsnooze: activeSection === "snoozed",
            };
      }
      const order = target.activeOrder;
      if (
        activeSection === "active" &&
        order.length === activeOrder.length &&
        order.every((key, index) => key === activeOrder[index])
      ) {
        return { kind: "none" };
      }
      const assignments = arrange(order, activeKeysById, activeReorderableKeys);
      if (assignments === null) return { kind: "none" };
      return {
        kind: "move-active",
        order,
        assignments,
        unpin: activePinned,
        unsettle: activeSettled,
        unsnooze: activeSection === "snoozed",
      };
    }
    case "settled":
      return activeSection === "settled" ? { kind: "none" } : { kind: "settle" };
    case "pinned": {
      const order = target.pinnedOrder;
      if (
        activeSection === "pinned" &&
        order.length === pinnedOrder.length &&
        order.every((key, index) => key === pinnedOrder[index])
      ) {
        return { kind: "none" };
      }
      const assignments = arrange(order, pinnedKeysById, reorderableKeys);
      if (assignments === null) return { kind: "none" };
      if (activeSection === "pinned") {
        return assignments.length === 0
          ? { kind: "none" }
          : { kind: "reorder-pinned", order, assignments };
      }
      return {
        kind: "pin",
        order,
        orderKey: assignments.find((assignment) => assignment.id === activeKey)?.orderKey,
        extraAssignments: activePinned
          ? assignments
          : assignments.filter((assignment) => assignment.id !== activeKey),
      };
    }
  }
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
      unsettledAt: null,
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

type LogicalSidebarProject = SidebarProject & {
  projectKey: string;
  memberProjectRefs: readonly {
    environmentId: string;
    projectId: string;
  }[];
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

/**
 * `delegatedUnderParent` holds the tasks linked environments run for a thread
 * the sidebar lists, by thread key; they show under that thread, as subagents do.
 */
export function filterSidebarV2VisibleThreads<
  T extends Pick<SidebarThreadSummary, "archivedAt" | "environmentId" | "id" | "lineage"> & {
    projectId: string;
  },
>(
  threads: readonly T[],
  scopedProjectKeys: ReadonlySet<string> | null,
  delegatedUnderParent: ReadonlySet<string>,
): T[] {
  return threads.filter(
    (thread) =>
      thread.archivedAt === null &&
      !isShownUnderParent(
        { environmentId: thread.environmentId, threadId: thread.id },
        thread.lineage,
        delegatedUnderParent,
      ) &&
      (scopedProjectKeys === null ||
        scopedProjectKeys.has(`${thread.environmentId}:${thread.projectId}`)),
  );
}

export interface SpawnedThreadNesting<TThread> {
  /** Spawned children withdrawn from the top level because they render under a listed ancestor. */
  readonly nestedKeys: ReadonlySet<string>;
  /** Spawned children withdrawn from every list because an ancestor is not listed. */
  readonly hiddenKeys: ReadonlySet<string>;
  /** Nested rows by the thread key of their top-most listed ancestor, oldest first. */
  readonly childrenByAnchorKey: ReadonlyMap<string, ReadonlyArray<TThread>>;
  /** The listed row that stands for a thread: its top-most listed ancestor, else itself. */
  readonly anchorKeyOf: (threadKey: string) => string;
}

const NO_SPAWNED_NESTING: SpawnedThreadNesting<never> = {
  nestedKeys: new Set(),
  hiddenKeys: new Set(),
  childrenByAnchorKey: new Map(),
  anchorKeyOf: (threadKey) => threadKey,
};

function createdAtMs(thread: { readonly createdAt: string }): number {
  const ms = Date.parse(thread.createdAt);
  return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms;
}

/**
 * Places each spawned child under its top-most listed ancestor, by lineage alone, whatever
 * its project. A child with an ancestor missing from `threads` (archived, filtered out or
 * deleted) is hidden until that ancestor is listed again, and a lineage cycle hides the
 * threads in it.
 */
export function nestSpawnedThreads<
  TThread extends Pick<SidebarThreadSummary, "environmentId" | "id" | "lineage" | "createdAt">,
>(threads: ReadonlyArray<TThread>): SpawnedThreadNesting<TThread> {
  if (!threads.some((thread) => isSpawnedChildLineage(thread.lineage))) return NO_SPAWNED_NESTING;
  const keyOf = (environmentId: EnvironmentId, threadId: ThreadId) =>
    scopedThreadKey(scopeThreadRef(environmentId, threadId));
  const byKey = new Map(threads.map((thread) => [keyOf(thread.environmentId, thread.id), thread]));
  const nestedKeys = new Set<string>();
  const hiddenKeys = new Set<string>();
  const anchorByKey = new Map<string, string>();
  const childrenByAnchorKey = new Map<string, TThread[]>();
  for (const [childKey, child] of byKey) {
    if (!isSpawnedChildLineage(child.lineage)) continue;
    const visited = new Set([childKey]);
    let current: TThread = child;
    let anchorKey: string | null = null;
    while (current.lineage.parentThreadId !== null) {
      const parentKey = keyOf(child.environmentId, current.lineage.parentThreadId);
      const parent = byKey.get(parentKey);
      if (parent === undefined || visited.has(parentKey)) break;
      visited.add(parentKey);
      if (!isSpawnedChildLineage(parent.lineage)) {
        anchorKey = parentKey;
        break;
      }
      current = parent;
    }
    if (anchorKey === null) {
      hiddenKeys.add(childKey);
      continue;
    }
    nestedKeys.add(childKey);
    anchorByKey.set(childKey, anchorKey);
    const siblings = childrenByAnchorKey.get(anchorKey);
    if (siblings === undefined) childrenByAnchorKey.set(anchorKey, [child]);
    else siblings.push(child);
  }
  for (const children of childrenByAnchorKey.values()) {
    children.sort((left, right) => {
      const leftMs = createdAtMs(left);
      const rightMs = createdAtMs(right);
      if (leftMs !== rightMs) return leftMs < rightMs ? -1 : 1;
      return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
    });
  }
  return {
    nestedKeys,
    hiddenKeys,
    childrenByAnchorKey,
    anchorKeyOf: (threadKey) => anchorByKey.get(threadKey) ?? threadKey,
  };
}

/** The list without the spawned children that nest elsewhere or are hidden; the same list when none are. */
export function withoutSpawnedThreads<
  TThread extends Pick<SidebarThreadSummary, "environmentId" | "id">,
>(list: readonly TThread[], nesting: SpawnedThreadNesting<unknown>): readonly TThread[] {
  if (nesting.nestedKeys.size === 0 && nesting.hiddenKeys.size === 0) return list;
  const kept = list.filter((thread) => {
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    return !nesting.nestedKeys.has(key) && !nesting.hiddenKeys.has(key);
  });
  return kept.length === list.length ? list : kept;
}

/** The nested rows to draw under an anchor: all while expanded, else only the open thread. */
export function visibleSpawnedChildren<
  TThread extends Pick<SidebarThreadSummary, "environmentId" | "id">,
>(
  children: ReadonlyArray<TThread>,
  expanded: boolean,
  routeThreadKey: string | null,
): ReadonlyArray<TThread> {
  if (expanded) return children;
  return children.filter(
    (child) => scopedThreadKey(scopeThreadRef(child.environmentId, child.id)) === routeThreadKey,
  );
}

/** The spawned children nested under any of `anchors`, for a collapsed group's status to count. */
export function spawnedChildrenOf<
  TThread extends Pick<SidebarThreadSummary, "environmentId" | "id">,
>(
  anchors: ReadonlyArray<Pick<SidebarThreadSummary, "environmentId" | "id">>,
  nesting: SpawnedThreadNesting<TThread>,
): TThread[] {
  if (nesting.childrenByAnchorKey.size === 0) return [];
  return anchors.flatMap(
    (anchor) =>
      nesting.childrenByAnchorKey.get(
        scopedThreadKey(scopeThreadRef(anchor.environmentId, anchor.id)),
      ) ?? [],
  );
}

export function buildBulkTitleRegenerationContextMenuItem(input: {
  supportedCount: number;
  actionableCount: number;
}): ContextMenuItem<"regenerate-title"> | null {
  if (input.supportedCount === 0) return null;
  if (input.actionableCount === 0) {
    return {
      id: "regenerate-title",
      label: `Regenerating… (${input.supportedCount})`,
      disabled: true,
    };
  }
  return {
    id: "regenerate-title",
    label: `Regenerate titles (${input.actionableCount})`,
  };
}

export function buildBulkUnpinContextMenuItem(input: {
  pinnedCount: number;
}): ContextMenuItem<"unpin"> | null {
  if (input.pinnedCount === 0) return null;
  return { id: "unpin", label: `Unpin (${input.pinnedCount})` };
}

export interface ThreadStatusPill {
  label:
    | "Working"
    | "Connecting"
    | "Completed"
    | "Failed"
    | "Pending Approval"
    | "Awaiting Input"
    | "Guest Request"
    | "Waiting"
    | "Plan Ready";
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
> & {
  lastVisitedAt?: string | null | undefined;
  pendingBackgroundTasks?: SidebarThreadSummary["pendingBackgroundTasks"] | undefined;
  blockedOnThreadWait?: boolean | undefined;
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
  const unsubscribeFocus = subscribeToTerminalFocusChanges(listener);
  const unsubscribeTerminals = useTerminalUiStateStore.subscribe(listener);
  const unsubscribeRightPanels = useRightPanelStore.subscribe(listener);
  const unsubscribeModelPicker = subscribeToModelPickerVisibility(listener);
  return () => {
    unsubscribeHold();
    unsubscribeFocus();
    unsubscribeTerminals();
    unsubscribeRightPanels();
    unsubscribeModelPicker();
  };
}

/**
 * Thread jump hints appear once the jump modifier has been held for a moment,
 * so a quick shortcut never flashes them, and hide as soon as it is released.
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

export function hasUnseenCompletion(thread: ThreadStatusInput): boolean {
  if (!thread.latestRun?.completedAt) return false;
  if (thread.latestRun.status === "interrupted" || thread.latestRun.status === "cancelled") {
    return false;
  }
  const completedAt = Date.parse(thread.latestRun.completedAt);
  if (Number.isNaN(completedAt)) return false;
  if (!thread.lastVisitedAt) return false;

  const lastVisitedAt = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(lastVisitedAt)) return true;
  return completedAt > lastVisitedAt;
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

/** The "New thread in" picker opens unless there is one open project or none; then the current context decides. */
export function shouldCreateNewThreadInCurrentProject(
  shiftKey: boolean,
  openProjectGroupCount: number,
  projectGroupCount: number,
): boolean {
  return shiftKey || openProjectGroupCount === 1 || projectGroupCount === 0;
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

  if (threadIds.length === 0) {
    return null;
  }

  if (currentThreadId === null) {
    return direction === "previous" ? (threadIds.at(-1) ?? null) : (threadIds[0] ?? null);
  }

  const currentIndex = threadIds.indexOf(currentThreadId);
  if (currentIndex === -1) {
    return null;
  }

  if (direction === "previous") {
    return currentIndex > 0 ? (threadIds[currentIndex - 1] ?? null) : null;
  }

  return currentIndex < threadIds.length - 1 ? (threadIds[currentIndex + 1] ?? null) : null;
}

export type SidebarThreadStatus =
  | "approval"
  | "input"
  | "decision"
  | "request"
  | "preparing"
  | "working"
  | "waiting"
  | "failed"
  | "limited"
  | "ready";

export interface SidebarStatusContext {
  readonly openDecision?: boolean;
}

export function shouldRecedeSidebarThread(input: {
  status: SidebarThreadStatus;
  isUnread: boolean;
  isWoke: boolean;
  isActive: boolean;
  isSelected: boolean;
}): boolean {
  if (
    input.isActive ||
    input.isSelected ||
    input.status === "input" ||
    input.status === "decision" ||
    input.status === "request"
  ) {
    return false;
  }
  if (input.status === "preparing" || input.status === "working" || input.status === "waiting") {
    return true;
  }
  if (input.status === "ready" || input.status === "approval") {
    return !input.isUnread && !input.isWoke;
  }
  return false;
}

type SidebarThreadStatusInput = Pick<
  SidebarThreadSummary,
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "runtime"
  | "blockedOnThreadWait"
>;

export function resolveSidebarThreadStatus(
  thread: SidebarThreadStatusInput,
  context: SidebarStatusContext = {},
): SidebarThreadStatus {
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return "approval";
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return "input";
  }
  // Above working: a `dp decision wait` keeps the turn running while it waits on the user.
  if (context.openDecision === true) return "decision";
  // A guest is waiting on the owner; the agent's own requests come first.
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return "request";
  }
  if (thread.runtime?.status === "running" && thread.blockedOnThreadWait === true) {
    return "waiting";
  }
  if (thread.runtime?.status === "preparing") {
    return "preparing";
  }
  if (
    thread.runtime !== null &&
    ["queued", "starting", "running", "waiting"].includes(thread.runtime.status)
  ) {
    return "working";
  }
  if (thread.runtime?.status === "idle") {
    return "waiting";
  }
  if (thread.runtime?.status === "failed") {
    return thread.runtime.lastErrorClass === "usage_limit" ? "limited" : "failed";
  }
  return "ready";
}

export type SidebarTerminalStatus = "terminal-busy" | "terminal-idle";

/** A thread open in a terminal shows that in its status slot unless it needs the person here. */
export function resolveSidebarTerminalStatus(
  status: SidebarThreadStatus,
  session: { readonly status: "busy" | "idle" | "shell" | "unknown" } | null,
): SidebarTerminalStatus | null {
  if (session === null) return null;
  if (status === "approval" || status === "input" || status === "decision" || status === "request")
    return null;
  return session.status === "busy" || session.status === "shell"
    ? "terminal-busy"
    : "terminal-idle";
}

/** Sidebar row status: a failure the user has already opened settles to ready, like Done. */
export function resolveSidebarRowStatus(
  thread: ThreadStatusInput & SidebarThreadStatusInput,
  context: SidebarStatusContext = {},
): SidebarThreadStatus {
  const status = resolveSidebarThreadStatus(thread, context);
  // A runtime failure without a failed run has nothing to date it, so it stays.
  if (status !== "failed" || thread.latestRun?.status !== "failed") return status;
  return hasUnseenRunFailure(thread) ? status : "ready";
}

/** What the window title says the open thread is doing, in the words its announcer uses. */
export function resolveWindowTitleThreadStatus(thread: SidebarThreadStatusInput): string | null {
  // A guest waiting doesn't hide that the agent is still working.
  switch (resolveSidebarThreadStatus({ ...thread, pendingGuestMessageCount: 0 })) {
    case "approval":
      return THREAD_STATUS_TEXT.approval;
    case "input":
      return THREAD_STATUS_TEXT.input;
    case "preparing":
    case "working":
      return THREAD_STATUS_TEXT.working;
    case "waiting":
      // Waiting on a child thread is still this turn, so it must not read as finished.
      return thread.runtime?.status === "running" ? THREAD_STATUS_TEXT.working : null;
    default:
      return null;
  }
}

export type SidebarGroupStatus =
  | { readonly kind: "needs-you"; readonly count: number }
  | { readonly kind: "failed"; readonly count: number }
  | { readonly kind: "working"; readonly count: number }
  | { readonly kind: "idle" };

/** A thread waiting on the person here: an approval, a question, a guest, a usage limit or a decision. */
export function isSidebarThreadNeedingYou(
  thread: ThreadStatusInput &
    SidebarThreadStatusInput &
    Pick<SidebarThreadSummary, "environmentId" | "id">,
  openDecisionThreadKeys: ReadonlySet<string>,
): boolean {
  const openDecision = openDecisionThreadKeys.has(
    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
  );
  switch (resolveSidebarRowStatus(thread, { openDecision })) {
    case "approval":
    case "input":
    case "request":
    case "limited":
    case "decision":
      return true;
    default:
      return false;
  }
}

/** The one state a collapsed group reports: needs-you, then failed, then working, else idle. */
export function resolveSidebarGroupStatus(
  threads: ReadonlyArray<
    ThreadStatusInput &
      SidebarThreadStatusInput &
      Pick<SidebarThreadSummary, "environmentId" | "id">
  >,
  openDecisionThreadKeys: ReadonlySet<string>,
): SidebarGroupStatus {
  let needsYou = 0;
  let failed = 0;
  let working = 0;
  for (const thread of threads) {
    if (isSidebarThreadNeedingYou(thread, openDecisionThreadKeys)) {
      needsYou++;
      continue;
    }
    const openDecision = openDecisionThreadKeys.has(
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    );
    switch (resolveSidebarRowStatus(thread, { openDecision })) {
      case "failed":
        failed++;
        break;
      case "working":
      case "preparing":
        working++;
        break;
    }
  }
  if (needsYou > 0) return { kind: "needs-you", count: needsYou };
  if (failed > 0) return { kind: "failed", count: failed };
  if (working > 0) return { kind: "working", count: working };
  return { kind: "idle" };
}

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

export interface SidebarFolder<TGroup, TThread, TInitiative, TRun = never> {
  readonly group: TGroup;
  readonly threads: ReadonlyArray<TThread>;
  readonly initiatives: ReadonlyArray<TInitiative>;
  readonly runs: ReadonlyArray<TRun>;
}

/**
 * Project folders holding their threads, as `groupSidebarThreadsByProject` places them, each
 * initiative in the folder of its first member's project, and each run in its driver's project
 * (else its supervisor's). A folder holding only an initiative or a run is kept; one whose
 * project has no folder is returned as unplaced.
 */
export function groupSidebarFolders<
  TGroup extends {
    readonly memberProjectRefs: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly projectId: string;
    }>;
  },
  TThread extends Pick<SidebarThreadSummary, "environmentId" | "projectId">,
  TInitiative extends { readonly members: ReadonlyArray<{ readonly thread: TThread }> },
  TRun extends {
    readonly driver: TThread | null;
    readonly supervisor: TThread | null;
  } = never,
>(input: {
  readonly groups: ReadonlyArray<TGroup>;
  readonly threads: ReadonlyArray<TThread>;
  readonly initiatives: ReadonlyArray<TInitiative>;
  readonly runs?: ReadonlyArray<TRun>;
  readonly keepEmpty: (group: TGroup) => boolean;
}): {
  readonly folders: ReadonlyArray<SidebarFolder<TGroup, TThread, TInitiative, TRun>>;
  readonly unplacedInitiatives: ReadonlyArray<TInitiative>;
  readonly unplacedRuns: ReadonlyArray<TRun>;
} {
  const folders = input.groups.map((group) => ({
    group,
    threads: [] as TThread[],
    initiatives: [] as TInitiative[],
    runs: [] as TRun[],
  }));
  const folderByProject = new Map<string, (typeof folders)[number]>();
  for (const folder of folders) {
    for (const ref of folder.group.memberProjectRefs) {
      folderByProject.set(`${ref.environmentId}:${ref.projectId}`, folder);
    }
  }
  const folderOf = (thread: TThread | null | undefined) =>
    thread === null || thread === undefined
      ? undefined
      : folderByProject.get(`${thread.environmentId}:${thread.projectId}`);
  for (const thread of input.threads) folderOf(thread)?.threads.push(thread);
  const unplacedInitiatives: TInitiative[] = [];
  for (const initiative of input.initiatives) {
    const folder = folderOf(initiative.members[0]?.thread);
    if (folder === undefined) unplacedInitiatives.push(initiative);
    else folder.initiatives.push(initiative);
  }
  const unplacedRuns: TRun[] = [];
  for (const run of input.runs ?? []) {
    const folder = folderOf(run.driver) ?? folderOf(run.supervisor);
    if (folder === undefined) unplacedRuns.push(run);
    else folder.runs.push(run);
  }
  return {
    folders: folders.filter(
      (folder) =>
        folder.threads.length > 0 ||
        folder.initiatives.length > 0 ||
        folder.runs.length > 0 ||
        input.keepEmpty(folder.group),
    ),
    unplacedInitiatives,
    unplacedRuns,
  };
}

export interface SidebarSectionLists<TThread> {
  readonly pinned: readonly TThread[];
  readonly active: readonly TThread[];
  readonly working: readonly TThread[];
  readonly snoozed: readonly TThread[];
  readonly settled: readonly TThread[];
}

type InitiativeGroupableSection = "active" | "working" | "settled";

export interface InitiativeGroupThread<TThread> {
  readonly thread: TThread;
  readonly section: InitiativeGroupableSection;
}

export interface InitiativeThreadGroup<TGroup, TThread> {
  readonly group: TGroup;
  /** Every listed thread, in the group's order. */
  readonly members: ReadonlyArray<InitiativeGroupThread<TThread>>;
  /** The rows to draw: all members, or only the route thread while collapsed. */
  readonly threads: ReadonlyArray<InitiativeGroupThread<TThread>>;
  readonly hiddenCount: number;
}

/**
 * Moves the threads an initiative lists out of the inbox, Working and Settled lists into its
 * group; pinned and snoozed threads stay put, and a thread joins only the first group. A
 * group with no movable thread is dropped; one with only settled threads goes to `settledGroups`.
 */
export function partitionInitiativeThreads<
  TGroup extends {
    readonly key: string;
    readonly environmentId: EnvironmentId;
    readonly threadIds: ReadonlyArray<ThreadId>;
  },
  TThread extends Pick<SidebarThreadSummary, "environmentId" | "id">,
>(
  sections: SidebarSectionLists<TThread>,
  groups: readonly TGroup[],
  options: {
    readonly routeThreadKey: string | null;
    readonly collapsedKeys: Readonly<Record<string, true>>;
  },
): {
  readonly groups: ReadonlyArray<InitiativeThreadGroup<TGroup, TThread>>;
  readonly settledGroups: ReadonlyArray<InitiativeThreadGroup<TGroup, TThread>>;
  readonly remaining: SidebarSectionLists<TThread>;
} {
  if (groups.length === 0) return { groups: [], settledGroups: [], remaining: sections };
  const placement = new Map<string, { readonly groupIndex: number; readonly rank: number }>();
  for (const [groupIndex, group] of groups.entries()) {
    for (const [rank, threadId] of group.threadIds.entries()) {
      const key = scopedThreadKey(scopeThreadRef(group.environmentId, threadId));
      if (!placement.has(key)) placement.set(key, { groupIndex, rank });
    }
  }
  const buckets = groups.map(() => [] as Array<InitiativeGroupThread<TThread> & { rank: number }>);
  const take = (list: readonly TThread[], section: InitiativeGroupableSection) => {
    const kept = list.filter((thread) => {
      const place = placement.get(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)));
      if (place === undefined) return true;
      buckets[place.groupIndex]!.push({ thread, section, rank: place.rank });
      return false;
    });
    return kept.length === list.length ? list : kept;
  };
  const remaining = {
    pinned: sections.pinned,
    active: take(sections.active, "active"),
    working: take(sections.working, "working"),
    snoozed: sections.snoozed,
    settled: take(sections.settled, "settled"),
  };
  const result: Array<InitiativeThreadGroup<TGroup, TThread>> = [];
  const settledGroups: Array<InitiativeThreadGroup<TGroup, TThread>> = [];
  for (const [groupIndex, group] of groups.entries()) {
    const bucket = buckets[groupIndex]!;
    if (bucket.length === 0) continue;
    const members = bucket
      .toSorted((left, right) => left.rank - right.rank)
      .map(({ thread, section }) => ({ thread, section }));
    if (members.every(({ section }) => section === "settled")) {
      settledGroups.push({ group, members, threads: members, hiddenCount: 0 });
      continue;
    }
    const threads =
      options.collapsedKeys[group.key] === true
        ? members.filter(
            ({ thread }) =>
              scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) ===
              options.routeThreadKey,
          )
        : members;
    result.push({ group, members, threads, hiddenCount: members.length - threads.length });
  }
  return { groups: result, settledGroups, remaining };
}

/** @public */
export interface RunThreadGroup<TGroup, TThread> {
  readonly group: TGroup;
  /** The current incarnation of each role, or null when that thread is in none of the lists. */
  readonly driver: TThread | null;
  readonly supervisor: TThread | null;
  /** Every incarnation taken out of the lists, in the group's order. */
  readonly members: ReadonlyArray<InitiativeGroupThread<TThread>>;
  /** The role whose incarnation is open, even when that thread is in none of the lists. */
  readonly routeRole: PluginRunRole | null;
}

/**
 * Moves every incarnation of a run's driver and supervisor out of the inbox, Working and
 * Settled lists; pinned and snoozed threads stay put. A run group always renders, and folds
 * into `settledGroups` only when the run is closed and nothing it took is unsettled.
 * @public
 */
export function partitionRunThreads<
  TGroup extends {
    readonly key: string;
    readonly environmentId: EnvironmentId;
    readonly threadIds: ReadonlyArray<ThreadId>;
    readonly driverThreadId: ThreadId | null;
    readonly supervisorThreadId: ThreadId | null;
    readonly run: {
      readonly state: PluginRunPairState;
      readonly roles: {
        readonly driver: { readonly threadIds: ReadonlyArray<ThreadId> };
        readonly supervisor: { readonly threadIds: ReadonlyArray<ThreadId> };
      };
    };
  },
  TThread extends Pick<SidebarThreadSummary, "environmentId" | "id">,
>(
  sections: SidebarSectionLists<TThread>,
  groups: readonly TGroup[],
  options: { readonly routeThreadKey: string | null },
): {
  readonly groups: ReadonlyArray<RunThreadGroup<TGroup, TThread>>;
  readonly settledGroups: ReadonlyArray<RunThreadGroup<TGroup, TThread>>;
  readonly remaining: SidebarSectionLists<TThread>;
} {
  if (groups.length === 0) return { groups: [], settledGroups: [], remaining: sections };
  const placement = new Map<string, { readonly groupIndex: number; readonly rank: number }>();
  for (const [groupIndex, group] of groups.entries()) {
    for (const [rank, threadId] of group.threadIds.entries()) {
      const key = scopedThreadKey(scopeThreadRef(group.environmentId, threadId));
      if (!placement.has(key)) placement.set(key, { groupIndex, rank });
    }
  }
  const buckets = groups.map(() => [] as Array<InitiativeGroupThread<TThread> & { rank: number }>);
  const take = (list: readonly TThread[], section: InitiativeGroupableSection) => {
    const kept = list.filter((thread) => {
      const place = placement.get(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)));
      if (place === undefined) return true;
      buckets[place.groupIndex]!.push({ thread, section, rank: place.rank });
      return false;
    });
    return kept.length === list.length ? list : kept;
  };
  const remaining = {
    pinned: sections.pinned,
    active: take(sections.active, "active"),
    working: take(sections.working, "working"),
    snoozed: sections.snoozed,
    settled: take(sections.settled, "settled"),
  };
  const result: Array<RunThreadGroup<TGroup, TThread>> = [];
  const settledGroups: Array<RunThreadGroup<TGroup, TThread>> = [];
  for (const [groupIndex, group] of groups.entries()) {
    const members = buckets[groupIndex]!.toSorted((left, right) => left.rank - right.rank).map(
      ({ thread, section }) => ({ thread, section }),
    );
    const holdsRoute = (role: PluginRunRole) =>
      options.routeThreadKey !== null &&
      group.run.roles[role].threadIds.some(
        (threadId) =>
          scopedThreadKey(scopeThreadRef(group.environmentId, threadId)) === options.routeThreadKey,
      );
    const entry: RunThreadGroup<TGroup, TThread> = {
      group,
      driver: members.find(({ thread }) => thread.id === group.driverThreadId)?.thread ?? null,
      supervisor:
        members.find(({ thread }) => thread.id === group.supervisorThreadId)?.thread ?? null,
      members,
      routeRole: holdsRoute("driver") ? "driver" : holdsRoute("supervisor") ? "supervisor" : null,
    };
    const folds =
      group.run.state === "closed" && members.every(({ section }) => section === "settled");
    (folds ? settledGroups : result).push(entry);
  }
  return { groups: result, settledGroups, remaining };
}

/** Pinned and snoozed threads are never taken: they stay where the user put them. */
export function selectNeedsYouThreads<
  TThread extends Pick<SidebarThreadSummary, "environmentId" | "id">,
>(
  sections: SidebarSectionLists<TThread>,
  isNeedsYou: (thread: TThread) => boolean,
): { readonly threads: readonly TThread[]; readonly keys: ReadonlySet<string> } {
  const threads: TThread[] = [];
  const keys = new Set<string>();
  for (const list of [sections.active, sections.working, sections.settled]) {
    for (const thread of list) {
      const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      if (keys.has(key) || !isNeedsYou(thread)) continue;
      keys.add(key);
      threads.push(thread);
    }
  }
  return { threads, keys };
}

export type ListInboxEntry<TThread, TGroup> =
  | { readonly kind: "thread"; readonly thread: TThread }
  | { readonly kind: "initiative"; readonly group: TGroup };

/**
 * An initiative takes the slot of its freshest member in the inbox as it stood before
 * members were pulled out. `remaining` is the inbox after, so the rows around a folder are
 * exactly the rows upstream would draw.
 */
export function placeListInitiatives<
  TThread extends Pick<SidebarThreadSummary, "environmentId" | "id">,
  TGroup extends { readonly members: ReadonlyArray<{ readonly thread: TThread }> },
>(input: {
  readonly inboxOrder: readonly TThread[];
  readonly remaining: readonly TThread[];
  readonly groups: readonly TGroup[];
  readonly hiddenKeys: ReadonlySet<string>;
}): ReadonlyArray<ListInboxEntry<TThread, TGroup>> {
  const keyOf = (thread: TThread) =>
    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  const remainingKeys = new Set(input.remaining.map(keyOf));
  const groupOfMember = new Map<string, TGroup>();
  for (const group of input.groups) {
    for (const member of group.members) {
      const key = keyOf(member.thread);
      if (!groupOfMember.has(key)) groupOfMember.set(key, group);
    }
  }
  const emitted = new Set<TGroup>();
  const entries: Array<ListInboxEntry<TThread, TGroup>> = [];
  for (const thread of input.inboxOrder) {
    const key = keyOf(thread);
    if (remainingKeys.has(key) && !input.hiddenKeys.has(key)) {
      entries.push({ kind: "thread", thread });
    }
    const group = groupOfMember.get(key);
    if (group !== undefined && !emitted.has(group)) {
      emitted.add(group);
      entries.push({ kind: "initiative", group });
    }
  }
  for (const group of input.groups) {
    if (!emitted.has(group)) entries.push({ kind: "initiative", group });
  }
  return entries;
}

/**
 * Runs a sorting strategy as if the items at `fixedIndices` were not in the list: they stay
 * still and the rows below them keep their place, so a block the strategy does not model
 * can sit inside a sortable list.
 */
export function skipFixedSortableItems(
  strategy: SortingStrategy,
  fixedIndices: ReadonlySet<number>,
): SortingStrategy {
  if (fixedIndices.size === 0) return strategy;
  let sourceRects: ClientRect[] | undefined;
  let innerRects: ClientRect[] = [];
  const innerIndex: number[] = [];
  return (args) => {
    if (fixedIndices.has(args.index) || fixedIndices.has(args.activeIndex)) return null;
    if (sourceRects !== args.rects) {
      sourceRects = args.rects;
      innerRects = [];
      innerIndex.length = 0;
      let shift = 0;
      for (let index = 0; index < args.rects.length; index += 1) {
        const rect = args.rects[index];
        if (fixedIndices.has(index)) {
          // The sidebar list spaces its rows with a 1px gap.
          if (rect) shift += rect.height + 1;
          innerIndex.push(-1);
          continue;
        }
        innerIndex.push(innerRects.length);
        innerRects.length += 1;
        if (rect) {
          innerRects[innerRects.length - 1] = {
            ...rect,
            top: rect.top - shift,
            bottom: rect.bottom - shift,
          };
        }
      }
    }
    const activeIndex = innerIndex[args.activeIndex] ?? -1;
    const overIndex = fixedIndices.has(args.overIndex)
      ? activeIndex
      : (innerIndex[args.overIndex] ?? -1);
    const index = innerIndex[args.index] ?? -1;
    if (activeIndex < 0 || index < 0) return null;
    return strategy({ ...args, rects: innerRects, activeIndex, overIndex, index });
  };
}

export type SidebarV2TopStatusKind =
  | "approval"
  | "decision"
  | "done"
  | "failed"
  | "limited"
  | "input"
  | "request"
  | "waiting"
  | "woke"
  | "working";

export function firstValidTimestampMs(
  ...candidates: ReadonlyArray<string | null | undefined>
): number {
  for (const candidate of candidates) {
    if (candidate == null) continue;
    const parsed = Date.parse(candidate);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

export { sortActiveThreadsByOrderKey as sortThreadsForSidebar } from "@t3tools/client-runtime/state/thread-sort";
export {
  sortInboxThreadsByReturn,
  sortWorkingThreadsBySend,
} from "@t3tools/client-runtime/state/thread-inbox";

export { pinOrderKeyBetween } from "@t3tools/client-runtime/state/thread-sort";
export { sortPinnedThreadsByOrderKey as sortPinnedThreadsForSidebar } from "@t3tools/client-runtime/state/thread-sort";

const EMPTY_CONTENT_MATCH_KEYS: ReadonlySet<string> = new Set<string>();

/**
 * Sidebar search results: title, branch, and pull request matches ranked as
 * the command palette ranks them, then threads listed only because their
 * messages match, in `contentMatchKeys` order.
 */
export function searchSidebarThreads<
  T extends ThreadSearchShell & {
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
  },
>(
  threads: readonly T[],
  query: string,
  contentMatchKeys: ReadonlySet<string> = EMPTY_CONTENT_MATCH_KEYS,
  now = Date.now(),
): { readonly titleMatches: T[]; readonly contentMatches: T[] } {
  const normalizedQuery = foldSearchQuery(query);
  if (normalizedQuery.length === 0) return { titleMatches: [], contentMatches: [] };
  const titleMatches = rankSearchItems(threads, (thread, options) =>
    scoreThreadSearch(normalizedQuery, threadSearchSubject(thread, null), now, {
      ...options,
      picks: false,
    }),
  ).map(({ item }) => item);
  const listed = new Set(titleMatches);
  // In the order the server ranked their messages, as the palette lists them.
  const threadByKey = new Map(
    threads.map((thread) => [
      threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
      thread,
    ]),
  );
  const contentMatches = [...contentMatchKeys].flatMap((key) => {
    const thread = threadByKey.get(key);
    return thread && !listed.has(thread) ? [thread] : [];
  });
  return { titleMatches, contentMatches };
}

export function pullRequestMatchesSearchQuery(
  pullRequest: Parameters<typeof threadPullRequestSearchTerms>[0],
  query: string,
): boolean {
  const normalizedQuery = normalizeSearchText(query);
  if (normalizedQuery.length === 0) return false;
  const haystack = normalizeSearchText(threadPullRequestSearchTerms(pullRequest).join(" "));
  return normalizedQuery.split(" ").every((token) => haystack.includes(token));
}

export function filterSidebarProjectScopeItems<TItem extends { readonly value: string }>(input: {
  items: readonly TItem[];
  query: string;
  matches: (item: TItem, query: string) => boolean;
}): readonly TItem[] {
  const query = input.query.trim();
  if (query.length === 0) return input.items;
  return input.items.filter((item) => item.value !== "all" && input.matches(item, query));
}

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
  thread: Pick<SidebarThreadSummary, "latestRun" | "runtime">,
): string | null {
  return resolveThreadWorkingStartedAt(thread);
}

export function resolveThreadStatusPill(input: {
  thread: ThreadStatusInput;
}): ThreadStatusPill | null {
  const { thread } = input;

  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return {
      label: "Pending Approval",
      colorClass: "text-amber-600 dark:text-amber-300/90",
      dotClass: "bg-amber-500 dark:bg-amber-300/90",
      pulse: false,
    };
  }

  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return {
      label: "Awaiting Input",
      colorClass: "text-indigo-600 dark:text-indigo-300/90",
      dotClass: "bg-indigo-500 dark:bg-indigo-300/90",
      pulse: false,
    };
  }

  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return {
      label: "Guest Request",
      colorClass: "text-guest-foreground",
      dotClass: "bg-guest",
      pulse: false,
    };
  }

  if (
    (thread.runtime?.status === "running" && thread.blockedOnThreadWait !== true) ||
    thread.runtime?.status === "waiting"
  ) {
    return {
      label: "Working",
      colorClass: "text-sky-600 dark:text-sky-300/80",
      dotClass: "bg-sky-500 dark:bg-sky-300/80",
      pulse: true,
    };
  }

  if (
    thread.runtime?.status === "preparing" ||
    thread.runtime?.status === "starting" ||
    thread.runtime?.status === "queued"
  ) {
    return {
      label: "Connecting",
      colorClass: "text-sky-600 dark:text-sky-300/80",
      dotClass: "bg-sky-500 dark:bg-sky-300/80",
      pulse: true,
    };
  }

  if (
    (thread.runtime?.status === "running" && thread.blockedOnThreadWait === true) ||
    backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])
  ) {
    return {
      label: "Waiting",
      colorClass: "text-sidebar-muted-foreground",
      dotClass: "bg-sidebar-muted-foreground",
      pulse: false,
    };
  }

  if (hasUnseenRunFailure(thread)) {
    return {
      label: "Failed",
      colorClass: "text-red-600 dark:text-red-300/90",
      dotClass: "bg-red-500 dark:bg-red-300/90",
      pulse: false,
    };
  }

  const hasPlanReadyPrompt =
    !thread.hasPendingUserInput &&
    thread.interactionMode === "plan" &&
    isLatestRunSettled(thread.latestRun, thread.runtime) &&
    thread.hasActionableProposedPlan;
  if (hasPlanReadyPrompt) {
    return {
      label: "Plan Ready",
      colorClass: "text-violet-600 dark:text-violet-300/90",
      dotClass: "bg-violet-500 dark:bg-violet-300/90",
      pulse: false,
    };
  }

  if (hasUnseenCompletion(thread)) {
    return {
      label: "Completed",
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
    sortThreads(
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
    )[0]?.id ?? null
  );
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
  sortOrder: SidebarProjectSortOrder,
  getProjectThreads: (project: TProject) => readonly ThreadSortInput[],
  compareTies: (left: TProject, right: TProject) => number,
): TProject[] {
  if (sortOrder === "manual") {
    return [...projects];
  }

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

export function sortLogicalProjectsForSidebar<
  TProject extends LogicalSidebarProject,
  TThread extends ScopedSidebarThread,
>(
  projects: readonly TProject[],
  threads: readonly TThread[],
  sortOrder: SidebarProjectSortOrder,
): TProject[] {
  const groupKeyByProjectRef = new Map(
    projects.flatMap((project) =>
      project.memberProjectRefs.map(
        (projectRef) =>
          [`${projectRef.environmentId}\0${projectRef.projectId}`, project.projectKey] as const,
      ),
    ),
  );
  const threadsByProjectKey = new Map<string, TThread[]>();
  for (const thread of threads) {
    if (thread.archivedAt !== null) continue;
    const projectKey = groupKeyByProjectRef.get(`${thread.environmentId}\0${thread.projectId}`);
    if (!projectKey) continue;
    const existing = threadsByProjectKey.get(projectKey);
    if (existing) {
      existing.push(thread);
    } else {
      threadsByProjectKey.set(projectKey, [thread]);
    }
  }

  return sortProjectsByActivity(
    projects,
    sortOrder,
    (project) => threadsByProjectKey.get(project.projectKey) ?? [],
    (left, right) =>
      left.title.localeCompare(right.title) || left.projectKey.localeCompare(right.projectKey),
  );
}

export function sortSidebarV2ProjectGroups<
  TProject extends LogicalSidebarProject,
  TThread extends ScopedSidebarThread &
    Pick<SidebarThreadSummary, "environmentId" | "id" | "lineage">,
>(
  projects: readonly TProject[],
  threads: readonly TThread[],
  sortOrder: SidebarProjectSortOrder,
  delegatedUnderParent: ReadonlySet<string>,
): TProject[] {
  return sortLogicalProjectsForSidebar(
    projects,
    filterSidebarV2VisibleThreads(threads, null, delegatedUnderParent),
    sortOrder,
  );
}

export function sortScopedProjectsForSidebar<
  TProject extends ScopedSidebarProject,
  TThread extends ScopedSidebarThread,
>(
  projects: readonly TProject[],
  threads: readonly TThread[],
  sortOrder: SidebarProjectSortOrder,
): TProject[] {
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
