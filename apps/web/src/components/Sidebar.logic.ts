import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  resolveThreadConnectionStatus,
  resolveThreadWorkingStartedAt,
  threadRuntimeCanArchive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { resolveBulkThreadActions } from "@t3tools/client-runtime/state/thread-selection";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import {
  filterVisibleThreadListThreads,
  type ThreadListSection,
} from "@t3tools/client-runtime/state/thread-list";
import {
  hasUnseenCompletion,
  resolveThreadListStatus,
  type ThreadListStatusInput,
  waitsOnlyOnUserAction,
} from "@t3tools/client-runtime/state/thread-status";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { threadPullRequestSearchTerms } from "@t3tools/shared/threadPullRequests";
import * as React from "react";
import { type M, mSource, msg } from "gt-react";
import type { MessageResolver } from "../i18n/messages";
import {
  isAtomCommandInterrupted,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { defaultAnimateLayoutChanges, type AnimateLayoutChanges } from "@dnd-kit/sortable";
import {
  type ContextMenuItem,
  type EnvironmentId,
  type ProjectId,
  type ResolvedKeybindingsConfig,
  type ScopedProjectRef,
  type ScopedThreadRef,
  type ThreadGroup,
} from "@t3tools/contracts";
import {
  buildGroupMenuItems,
  canMarkLatestRunUnread,
  joinMenuGroups,
  type ThreadActionMenuId,
} from "./threadActionMenu.logic";
import type { SidebarProjectSortOrder, SidebarThreadSortOrder } from "@t3tools/contracts/settings";
import type { AsyncResult } from "effect/reactivity";
import {
  effectiveSnoozed,
  hasUnseenRunFailure,
  type SnoozePreset,
  type ThreadSnoozeShell,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  activeOrderKeyAt,
  getThreadSortTimestamp,
  pinOrderKeyBetween,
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

// Snoozed rows cannot accept drops without a wake time. Working rows only drag out as chat context.

export type SidebarSection = ThreadListSection;

const SIDEBAR_MARKER_PREFIX = "sidebar-marker-";

export type SidebarListMarker =
  | "pinned-header"
  | "active-placeholder"
  | "settled-placeholder"
  | "pinned-divider"
  | "working-header"
  | "snoozed-header"
  | "settled-header";

export function sidebarMarkerId(marker: SidebarListMarker): string {
  return `${SIDEBAR_MARKER_PREFIX}${marker}`;
}

export type SidebarListItem =
  | {
      readonly kind: "thread";
      readonly key: string;
      readonly section: SidebarSection;
      /** The thread group this row lists under. */
      readonly group?: string;
      /** A member of a collapsed group. It keeps its place in the order and draws no row. */
      readonly hidden?: true;
    }
  | {
      /** A thread group's heading. Its members follow it. */
      readonly kind: "group";
      readonly key: string;
      readonly section: SidebarSection;
      readonly group: string;
      readonly collapsed?: true;
    }
  | { readonly kind: "marker"; readonly marker: SidebarListMarker };

export function sidebarListItemId(item: SidebarListItem): string {
  return item.kind === "marker" ? sidebarMarkerId(item.marker) : item.key;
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
  /** The headings and threads of the target section, in the order the drop gives them. */
  readonly rows: readonly string[];
  /** The group the dropped thread ends in. */
  readonly group: string | null;
  /**
   * The threads whose order keys bound the dropped rows. Set when the target section lists a
   * group: a group takes the place of its first member, so the rows next to the drop are not
   * always the bounds.
   */
  readonly bounds?: { readonly before: string | null; readonly after: string | null };
  /** The member that becomes first in the dragged thread's group once the thread moves. */
  readonly heir?: string;
  /** The members that list above the dropped thread in the group it ends in, in order. */
  readonly above?: readonly string[];
  /** The row keeps its place and its group, so the drop changes nothing. */
  readonly stays?: true;
};

const inGroup = (item: SidebarListItem | undefined, group: string) =>
  item?.kind === "thread" && item.group === group;
const hiddenIn = (item: SidebarListItem | undefined, group: string) =>
  item?.kind === "thread" && item.group === group && item.hidden === true;

/**
 * Where a drag over `overId` puts the dragged row. A thread dropped under a group's heading or
 * between its members joins the group; dropped anywhere else in Pinned or Active, it leaves its
 * group. A heading moves with its members, within its section and never into another group.
 * In Active, groups list above ungrouped threads, so a drop across that line returns null.
 */
export function resolveSidebarDropTarget(
  items: readonly SidebarListItem[],
  activeKey: string,
  overId: string,
): SidebarDropTarget | null {
  const activeIndex = items.findIndex((item) => sidebarListItemId(item) === activeKey);
  const overIndex = items.findIndex((item) => sidebarListItemId(item) === overId);
  const active = items[activeIndex];
  const over = items[overIndex];
  if (!active || !over || active.kind === "marker") return null;
  let end = activeIndex + 1;
  if (active.kind === "group") while (inGroup(items[end], active.group)) end += 1;
  const block = items.slice(activeIndex, end);
  const rest = [...items.slice(0, activeIndex), ...items.slice(end)];
  const down = overIndex > activeIndex;
  let at = down ? Math.max(activeIndex, overIndex - block.length + 1) : overIndex;
  const prior = rest[at - 1];
  if (active.kind === "group") {
    const host = prior?.kind === "marker" ? undefined : prior?.group;
    if (host !== undefined && inGroup(rest[at], host)) {
      if (down) while (inGroup(rest[at], host)) at += 1;
      else {
        while (inGroup(rest[at - 1], host)) at -= 1;
        at -= 1;
      }
    }
  } else if (over.kind === "group" && !down) {
    // A collapsed heading takes the drop, whichever member the open thread leaves visible.
    if (over.collapsed || !inGroup(items[overIndex + 1], over.group)) at += 1;
  } else if (down && over.kind === "thread" && over.group !== undefined) {
    // Below a collapsed group's visible row, the drop lands past the rows it hides.
    while (hiddenIn(rest[at], over.group)) at += 1;
  }
  const moved = [...rest.slice(0, at), ...block, ...rest.slice(at)];
  const section = sectionAtSidebarSlot(moved, at);
  if (section === "working" || section === "snoozed") return null;
  if (active.kind === "group" && (section !== active.section || section === "settled")) return null;
  const pinnedOrder: string[] = [];
  const activeOrder: string[] = [];
  const pinnedRows: string[] = [];
  const activeRows: string[] = [];
  let listsGroup = active.kind === "group" || active.group !== undefined;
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
      continue;
    }
    (currentSection === "pinned" ? pinnedRows : activeRows).push(item.key);
    if (item.kind === "thread")
      (currentSection === "pinned" ? pinnedOrder : activeOrder).push(item.key);
    else if (currentSection === section) listsGroup = true;
  }
  const before = moved[at - 1];
  const after = moved[at + block.length];
  const own = active.kind === "group" ? active.group : (active.group ?? null);
  const group =
    active.kind === "group" || section === "settled" || overIndex === activeIndex
      ? own
      : before?.kind === "group"
        ? before.group
        : before?.kind === "thread" &&
            before.group !== undefined &&
            (inGroup(after, before.group) || before.group === own)
          ? before.group
          : null;
  const loose = (item: SidebarListItem | undefined) =>
    item?.kind === "thread" && item.group === undefined;
  const below = moved
    .slice(at + block.length)
    .find((item, index, rest) =>
      item.kind === "marker"
        ? !item.marker.endsWith("-placeholder")
        : item.kind === "thread" || inGroup(rest[index + 1], item.group),
    );
  // Active lists groups before ungrouped threads, so a row cannot land on the other side of that line.
  const crosses =
    group === null
      ? below?.kind === "group" || (below?.kind === "thread" && !loose(below))
      : loose(before);
  if (section === "active" && crosses) return null;
  // The first member of a row's unit: the row itself, or the first member of its group.
  const lead = (index: number, step: 1 | -1): string | null => {
    const item = moved[index];
    if (!item) return null;
    if (item.kind === "marker") {
      // The Pinned label and the placeholders sit inside a section, before its rows. A drop on
      // one still has the section's first row as its bound; without it the keys sort last.
      return item.marker === "pinned-header" || item.marker.endsWith("-placeholder")
        ? lead(index + step, step)
        : null;
    }
    // In Active, a unit is bounded only by units of its own kind.
    if (section === "active" && loose(item) === (group !== null)) return lead(index + step, step);
    if (loose(item)) return item.key;
    let first = index;
    while (inGroup(moved[first - 1], item.group!)) first -= 1;
    if (item.kind === "group") first += 1;
    const member = moved[first];
    // A heading that lost its only member to this drag has no unit.
    return inGroup(member, item.group!) ? sidebarListItemId(member!) : lead(index + step, step);
  };
  const joins = active.kind === "thread" && group !== null;
  const next = items[activeIndex + 1];
  const heir =
    active.kind === "thread" &&
    active.group !== undefined &&
    items[activeIndex - 1]?.kind === "group" &&
    inGroup(next, active.group) &&
    !(group === active.group && before?.kind === "group")
      ? sidebarListItemId(next!)
      : undefined;
  let top = at;
  if (joins) while (inGroup(moved[top - 1], group)) top -= 1;
  return {
    ...(heir === undefined ? {} : { heir }),
    ...(joins ? { above: moved.slice(top, at).map(sidebarListItemId) } : {}),
    ...(at === activeIndex && group === own ? { stays: true as const } : {}),
    section,
    pinnedOrder,
    activeOrder,
    rows: section === "pinned" ? pinnedRows : section === "active" ? activeRows : [],
    group,
    ...(listsGroup && section !== "settled"
      ? {
          bounds: {
            before:
              joins && before?.kind === "thread" ? before.key : lead(at - (joins ? 2 : 1), -1),
            after: joins
              ? inGroup(after, group)
                ? sidebarListItemId(after!)
                : null
              : lead(at + block.length, 1),
          },
        }
      : {}),
  };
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
      readonly order: readonly string[];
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

/**
 * `count` new order keys, in order, for rows dropped between the `bounds` threads. Null when a
 * bounding thread has no stored key or the keys leave no room.
 */
function orderKeysWithin(
  bounds: NonNullable<SidebarDropTarget["bounds"]>,
  keysById: ReadonlyMap<string, string | null | undefined>,
  count: number,
  section: SidebarDropTarget["section"],
): string[] | null {
  const keyOf = (id: string | null) => (id === null ? null : (keysById.get(id) ?? undefined));
  const before = keyOf(bounds.before);
  const after = keyOf(bounds.after);
  if (before === undefined || after === undefined) return null;
  const taken = new Set(keysById.values());
  // Leave space above the first Active row for future returns.
  const topKey = section === "active" ? activeOrderKeyAt(Date.now()) : null;
  let lower =
    before === null && topKey !== null && (after === null || topKey < after) ? topKey : before;
  const keys: string[] = [];
  while (keys.length < count) {
    let key = pinOrderKeyBetween(lower, after);
    while (key !== null && taken.has(key)) key = pinOrderKeyBetween(key, after);
    if (key === null) return null;
    keys.push(key);
    lower = key;
  }
  return keys;
}

/**
 * The key writes that move a group to `target`. `members` are the group's threads that hold a
 * place in the section, in order. They take new keys in a row, so the group stays one block.
 */
export function planSidebarGroupMove(input: {
  readonly members: readonly string[];
  readonly target: Pick<SidebarDropTarget, "section" | "bounds">;
  readonly keysById: ReadonlyMap<string, string | null | undefined>;
  readonly reorderableKeys: ReadonlySet<string>;
}): ReadonlyArray<{ readonly id: string; readonly orderKey: string }> | null {
  const { members, target } = input;
  if (!target.bounds || members.some((key) => !input.reorderableKeys.has(key))) return null;
  const keys = orderKeysWithin(target.bounds, input.keysById, members.length, target.section);
  return keys && keys.map((orderKey, index) => ({ id: members[index]!, orderKey }));
}

export function planSidebarThreadDrop(input: {
  readonly activeKey: string;
  readonly activeSection: SidebarSection;
  readonly activePinned?: boolean;
  readonly activeSettled?: boolean;
  readonly supportsSettlement?: boolean;
  readonly target: Pick<
    SidebarDropTarget,
    "section" | "pinnedOrder" | "activeOrder" | "bounds" | "heir" | "above" | "stays"
  >;
  readonly pinnedOrder: readonly string[];
  readonly pinnedKeysById: ReadonlyMap<string, string | null | undefined>;
  readonly reorderableKeys: ReadonlySet<string>;
  readonly activeOrder: readonly string[];
  readonly activeKeysById: ReadonlyMap<string, string | null | undefined>;
}): SidebarThreadDropPlan {
  const {
    activeKey,
    activeSection,
    activePinned = activeSection === "pinned",
    activeSettled = activeSection === "settled",
    target,
    pinnedOrder,
    pinnedKeysById,
    reorderableKeys: writable,
    activeOrder,
    activeKeysById,
  } = input;
  // An unpinned member of a pinned group has a section other than its row's. Without this, a
  // drop back on its own place would pin it.
  if (activeSection === "working" || target.stays) return { kind: "none" };
  if (input.supportsSettlement === false && (target.section === "settled" || activeSettled)) {
    return { kind: "none" };
  }
  // With an heir, a drop that keeps the thread order still writes keys: see `arrange`.
  const arrange = (
    order: readonly string[],
    keysById: ReadonlyMap<string, string | null | undefined>,
  ) => {
    if (!writable.has(activeKey)) return null;
    if (target.bounds) {
      // A group sits at its first member. The next member takes that key, so the group stays put.
      // In Pinned the next member can be unpinned: the key pins it, and the group stays pinned.
      const own = keysById.get(activeKey);
      const heir =
        target.heir !== undefined &&
        activeSection === target.section &&
        own != null &&
        (target.section === "pinned" || keysById.get(target.heir) != null)
          ? { id: target.heir, orderKey: own }
          : null;
      // An heir on an offline machine cannot take the key, so the group would move with the thread.
      if (heir && !writable.has(heir.id)) return null;
      if (heir && own != null && target.section === "pinned") {
        // Machines choose pin keys alone, so a row next to the group can hold the same key. Equal
        // keys order by thread identity, and the heir's differs. It takes a key on its own side.
        const at = order.indexOf(heir.id);
        const tied = (id: string) => id !== activeKey && id !== heir.id && keysById.get(id) === own;
        const above = order.slice(0, at).some(tied);
        const below = order.slice(at + 1).some(tied);
        if (above || below) {
          let lower: string | null = null;
          let upper: string | null = null;
          for (const key of keysById.values()) {
            if (key == null) continue;
            if (key < own && (lower === null || key > lower)) lower = key;
            if (key > own && (upper === null || key < upper)) upper = key;
          }
          // Tied rows on both sides leave no key that holds the place.
          const orderKey =
            above && below
              ? null
              : above
                ? pinOrderKeyBetween(own, upper)
                : pinOrderKeyBetween(lower, own);
          if (orderKey === null) return null;
          heir.orderKey = orderKey;
        }
      }
      const placed = heir ? new Map([...keysById, [heir.id, heir.orderKey]]) : keysById;
      // A pinned group lists its members with no key last, oldest first. Each one above the
      // drop takes a key, so the thread can list below it.
      const above = target.section === "pinned" ? target.above : undefined;
      const from = above?.findIndex((id) => placed.get(id) == null) ?? -1;
      const run = above && from !== -1 ? [...above.slice(from), activeKey] : [activeKey];
      const { before, after } = target.bounds;
      const open = from > 0 || (above && after !== null && placed.get(after) == null);
      const keys =
        from === 0 || run.some((id) => !writable.has(id))
          ? null
          : orderKeysWithin(
              {
                before: above && from > 0 ? above[from - 1]! : before,
                after: open ? null : after,
              },
              placed,
              run.length,
              target.section,
            );
      if (keys) {
        const moved = run.map((id, index) => ({ id, orderKey: keys[index]! }));
        return [moved.at(-1)!, ...(heir ? [heir] : []), ...moved.slice(0, -1)];
      }
      // With no key to write, a thread that changes section takes that section's default place.
      return activeSection === target.section ? null : [];
    }
    const assignments = planPinnedReorder({
      orderedIds: order.filter((key) => writable.has(key) || keysById.get(key) != null),
      keysById,
      movedId: activeKey,
      writableIds: writable,
      // Leave space above the first Active row for future returns.
      topKey: target.section === "active" ? activeOrderKeyAt(Date.now()) : null,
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
      const order = target.activeOrder;
      if (
        activeSection === "active" &&
        target.heir === undefined &&
        order.length === activeOrder.length &&
        order.every((key, index) => key === activeOrder[index])
      ) {
        return { kind: "none" };
      }
      const assignments = arrange(order, activeKeysById);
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
        target.heir === undefined &&
        order.length === pinnedOrder.length &&
        order.every((key, index) => key === pinnedOrder[index])
      ) {
        return { kind: "none" };
      }
      const assignments = arrange(order, pinnedKeysById);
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

export async function archiveSelectedThreadEntries<
  TEntry extends { readonly threadKey: string },
>(input: {
  entries: readonly TEntry[];
  archive: (entry: TEntry) => Promise<{
    readonly archived: boolean;
    readonly result: AtomCommandResult<unknown, unknown> | null;
  }>;
}) {
  const archivedThreadKeys = new Set<string>();
  let firstArchiveFailure: AsyncResult.Failure<unknown, unknown> | null = null;
  let firstNavigationFailure: AsyncResult.Failure<unknown, unknown> | null = null;

  const outcomes = await Promise.all(
    input.entries.map(async (entry) => ({
      threadKey: entry.threadKey,
      outcome: await input.archive(entry),
    })),
  );

  for (const { threadKey, outcome } of outcomes) {
    const { archived, result } = outcome;
    if (archived) {
      archivedThreadKeys.add(threadKey);
    }
    if (result === null) continue;
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      if (archived) firstNavigationFailure ??= result;
      else firstArchiveFailure ??= result;
    }
  }

  return { archivedThreadKeys, firstArchiveFailure, firstNavigationFailure };
}

export interface WebBulkThreadActionsPlan {
  readonly selectedThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly pin: ReadonlyArray<EnvironmentThreadShell>;
  readonly unpin: ReadonlyArray<EnvironmentThreadShell>;
  readonly snooze: ReadonlyArray<EnvironmentThreadShell>;
  readonly unsnooze: ReadonlyArray<EnvironmentThreadShell>;
  readonly settle: ReadonlyArray<EnvironmentThreadShell>;
  readonly unsettle: ReadonlyArray<EnvironmentThreadShell>;
  readonly markUnread: ReadonlyArray<EnvironmentThreadShell>;
  readonly supportedTitleRegenCount: number;
  readonly regenerateTitle: ReadonlyArray<EnvironmentThreadShell>;
  readonly archive: ReadonlyArray<EnvironmentThreadShell>;
  readonly delete: ReadonlyArray<EnvironmentThreadShell>;
  readonly canOperatePin: boolean;
  readonly canOperateUnpin: boolean;
  readonly canTriageSnooze: boolean;
  readonly canTriageUnsnooze: boolean;
  readonly canTriageSettle: boolean;
  readonly canTriageUnsettle: boolean;
  readonly canOperateTitleRegen: boolean;
  readonly canOperateGroup: boolean;
  readonly canOperateArchive: boolean;
  readonly canOperateDelete: boolean;
}

export function resolveWebBulkThreadPlan(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly now: string;
  readonly serverConfigEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly canOperateEnvironment: (environmentId: EnvironmentId) => boolean;
  readonly isTriageAllowed: (environmentId: EnvironmentId) => boolean;
}): WebBulkThreadActionsPlan {
  const sharedPlan = resolveBulkThreadActions({
    threads: input.threads,
    now: input.now,
    settlementEnvironmentIds: input.serverConfigEnvironmentIds,
    snoozeEnvironmentIds: input.serverConfigEnvironmentIds,
    pinningEnvironmentIds: input.serverConfigEnvironmentIds,
    titleRegenerationEnvironmentIds: input.serverConfigEnvironmentIds,
    // Partition by thread state and server support; evaluate permissions per target bucket below
    // so read-only contexts can still show disabled actions matching the single-thread menu.
    canOperateEnvironment: () => true,
    isTriageAllowed: () => true,
  });

  const markUnread = input.threads.filter(
    (thread) => canMarkLatestRunUnread(thread.latestRun) && threadRuntimeCanArchive(thread.runtime),
  );
  const supportedTitleRegenCount = input.threads.filter((thread) =>
    input.serverConfigEnvironmentIds.has(thread.environmentId),
  ).length;

  const canOperateAll = (list: ReadonlyArray<EnvironmentThreadShell>) =>
    list.length > 0 && list.every((thread) => input.canOperateEnvironment(thread.environmentId));
  const canTriageAll = (list: ReadonlyArray<EnvironmentThreadShell>) =>
    list.length > 0 && list.every((thread) => input.isTriageAllowed(thread.environmentId));

  return {
    selectedThreads: sharedPlan.selectedThreads,
    pin: sharedPlan.pin,
    unpin: sharedPlan.unpin,
    snooze: sharedPlan.snooze,
    unsnooze: sharedPlan.unsnooze,
    settle: sharedPlan.settle,
    unsettle: sharedPlan.unsettle,
    markUnread,
    supportedTitleRegenCount,
    regenerateTitle: sharedPlan.regenerateTitle,
    archive: sharedPlan.archive,
    delete: sharedPlan.delete,
    canOperatePin: canOperateAll(sharedPlan.pin),
    canOperateUnpin: canOperateAll(sharedPlan.unpin),
    canTriageSnooze: canTriageAll(sharedPlan.snooze),
    canTriageUnsnooze: canTriageAll(sharedPlan.unsnooze),
    canTriageSettle: canTriageAll(sharedPlan.settle),
    canTriageUnsettle: canTriageAll(sharedPlan.unsettle),
    canOperateTitleRegen: canOperateAll(sharedPlan.regenerateTitle),
    canOperateGroup: canOperateAll(sharedPlan.selectedThreads),
    canOperateArchive: canOperateAll(sharedPlan.archive),
    canOperateDelete: canOperateAll(sharedPlan.delete),
  };
}

function buildBulkTitleRegenerationContextMenuItem(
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

function buildBulkUnpinContextMenuItem(
  input: {
    pinnedCount: number;
  },
  m: M,
): ContextMenuItem<"unpin"> | null {
  if (input.pinnedCount === 0) return null;
  return { id: "unpin", label: m(msg`Unpin (${{ count: input.pinnedCount }})`) };
}

export function buildBulkThreadContextMenuItems(
  input: {
    readonly plan: WebBulkThreadActionsPlan;
    readonly snoozePresets: ReadonlyArray<SnoozePreset>;
    readonly groups: ReadonlyArray<ThreadGroup> | null;
    readonly confirmsDelete: boolean;
  },
  m: M = mSource,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  const { plan, snoozePresets, groups, confirmsDelete } = input;
  const unpinMenuItem = buildBulkUnpinContextMenuItem({ pinnedCount: plan.unpin.length }, m);
  const titleRegenerationMenuItem = buildBulkTitleRegenerationContextMenuItem(
    {
      supportedCount: plan.supportedTitleRegenCount,
      actionableCount: plan.regenerateTitle.length,
    },
    m,
  );

  const statusGroup: Array<ContextMenuItem<ThreadActionMenuId>> = [
    ...(plan.pin.length > 0
      ? [
          {
            id: "pin" as const,
            label: m(msg`Pin (${{ count: plan.pin.length }})`),
            disabled: !plan.canOperatePin,
          },
        ]
      : []),
    ...(unpinMenuItem ? [{ ...unpinMenuItem, disabled: !plan.canOperateUnpin }] : []),
    ...(plan.unsnooze.length > 0
      ? [
          {
            id: "unsnooze" as const,
            label: m(msg`Wake (${{ count: plan.unsnooze.length }})`),
            disabled: !plan.canTriageUnsnooze,
          },
        ]
      : []),
    ...(plan.snooze.length > 0
      ? [
          {
            id: "snooze" as const,
            label: m(msg`Snooze (${{ count: plan.snooze.length }})`),
            disabled: !plan.canTriageSnooze,
            children: [
              ...snoozePresets.map((preset) => ({
                id: `snooze:${preset.id}` as const,
                label: preset.label,
                detail: preset.whenLabel,
                disabled: !plan.canTriageSnooze,
              })),
              {
                id: "snooze:custom" as const,
                label: m(msg`Custom…`),
                separatorBefore: snoozePresets.length > 0,
                disabled: !plan.canTriageSnooze,
              },
            ],
          },
        ]
      : []),
    ...(plan.settle.length > 0
      ? [
          {
            id: "settle" as const,
            label: m(msg`Settle (${{ count: plan.settle.length }})`),
            disabled: !plan.canTriageSettle,
          },
        ]
      : []),
    ...(plan.unsettle.length > 0
      ? [
          {
            id: "unsettle" as const,
            label: m(msg`Un-settle (${{ count: plan.unsettle.length }})`),
            disabled: !plan.canTriageUnsettle,
          },
        ]
      : []),
    ...(plan.markUnread.length > 0
      ? [
          {
            id: "mark-unread" as const,
            label: m(msg`Mark unread (${{ count: plan.markUnread.length }})`),
          },
        ]
      : []),
  ];

  const organizeGroup: Array<ContextMenuItem<ThreadActionMenuId>> = [
    ...(titleRegenerationMenuItem
      ? [
          {
            ...titleRegenerationMenuItem,
            disabled: titleRegenerationMenuItem.disabled || !plan.canOperateTitleRegen,
          },
        ]
      : []),
    ...(groups !== null
      ? buildGroupMenuItems(
          {
            grouped: plan.selectedThreads.some((thread) => thread.group),
            groups,
            disabled: !plan.canOperateGroup,
          },
          m,
        )
      : []),
  ];

  const deleteCount = plan.delete.length;
  const archiveCount = plan.archive.length;
  const removeGroup: Array<ContextMenuItem<ThreadActionMenuId>> = [
    archiveCount > 0
      ? {
          id: "archive",
          label: m(msg`Archive (${{ count: archiveCount }})`),
          disabled: !plan.canOperateArchive,
        }
      : {
          id: "archive",
          label: m(msg({ context: "verb, archive the thread" })`Archive`),
          disabled: true,
        },
    {
      id: "delete",
      label: confirmsDelete
        ? m(msg`Delete (${{ count: deleteCount }})…`)
        : m(msg`Delete (${{ count: deleteCount }})`),
      destructive: true,
      disabled: !plan.canOperateDelete,
    },
  ];

  return joinMenuGroups([statusGroup, organizeGroup, removeGroup]);
}

export interface ThreadStatusPill {
  /** A `msg()` string; render it through `useMessages()`. */
  label: string;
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
  | "connectionPhase"
  | "remoteWorking"
> & {
  lastVisitedAt?: string | null | undefined;
  pendingBackgroundTasks?: SidebarThreadSummary["pendingBackgroundTasks"] | undefined;
  source?:
    | Pick<SidebarThreadSummary["source"], "pendingRuntimeRequest" | "latestRunQuiet">
    | undefined;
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

/** The "New thread in" picker opens unless there is one open project or none; then the current context decides. */
export function shouldCreateNewThreadInCurrentProject(
  shiftKey: boolean,
  openProjectGroupCount: number,
  projectGroupCount: number,
): boolean {
  return shiftKey || openProjectGroupCount === 1 || projectGroupCount === 0;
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
      label: msg("Pending Approval"),
      colorClass: "text-amber-600 dark:text-amber-300/90",
      dotClass: "bg-amber-500 dark:bg-amber-300/90",
      pulse: false,
    };
  }

  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return {
      label: waitsOnlyOnUserAction(thread) ? msg("Needs you") : msg("Awaiting Input"),
      colorClass: "text-indigo-600 dark:text-indigo-300/90",
      dotClass: "bg-indigo-500 dark:bg-indigo-300/90",
      pulse: false,
    };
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

  if (
    thread.remoteWorking ||
    (thread.runtime?.status === "running" && thread.blockedOnThreadWait !== true) ||
    thread.runtime?.status === "waiting"
  ) {
    return {
      label: msg("Working"),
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
      label: msg("Connecting"),
      colorClass: "text-sky-600 dark:text-sky-300/80",
      dotClass: "bg-sky-500 dark:bg-sky-300/80",
      pulse: true,
    };
  }

  const waiting = {
    label: msg("Waiting"),
    colorClass: "text-sidebar-muted-foreground",
    dotClass: "bg-sidebar-muted-foreground",
    pulse: false,
  };
  if (thread.runtime?.status === "running" && thread.blockedOnThreadWait === true) return waiting;

  // A failed run goes to the inbox even while background work holds the thread.
  if (hasUnseenRunFailure(thread)) {
    return {
      label: msg("Failed"),
      colorClass: "text-red-600 dark:text-red-300/90",
      dotClass: "bg-red-500 dark:bg-red-300/90",
      pulse: false,
    };
  }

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

export function sortSidebarProjectGroups<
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
    filterVisibleThreadListThreads(threads, { delegatedUnderParent }),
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

export interface ThreadGroupDestination {
  readonly projectRef: ScopedProjectRef;
  readonly projectLabel: string;
  /** The machine's name, when the destinations are on more than one machine. */
  readonly environmentLabel: string | null;
}

/**
 * Where "New thread in group" can start a thread: each project and machine that holds a member
 * of the group, in member order. `projectLabel` returns null where a thread cannot start: the
 * project is gone or archived, or its machine is offline, has Thread groups off, or does not
 * let this client start threads.
 */
export function threadGroupDestinations(input: {
  readonly members: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }>;
  readonly projectLabel: (projectRef: ScopedProjectRef) => string | null;
  readonly environmentLabel: (environmentId: EnvironmentId) => string | null;
}): ThreadGroupDestination[] {
  const seen = new Set<string>();
  const destinations: Array<Omit<ThreadGroupDestination, "environmentLabel">> = [];
  for (const { environmentId, projectId } of input.members) {
    const key = `${environmentId}:${projectId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const projectRef = { environmentId, projectId };
    const projectLabel = input.projectLabel(projectRef);
    if (projectLabel !== null) destinations.push({ projectRef, projectLabel });
  }
  const machines = new Set(destinations.map(({ projectRef }) => projectRef.environmentId));
  return destinations.map((destination) => ({
    ...destination,
    environmentLabel:
      machines.size > 1 ? input.environmentLabel(destination.projectRef.environmentId) : null,
  }));
}
