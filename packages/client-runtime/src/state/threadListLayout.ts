// oxlint-disable effecttsgo/global-date -- list rows read the wall clock for labels and snooze menus.
import {
  threadGroupRows,
  groupRowsEqual,
  type ThreadGroupRow,
  adjacentGroupMembers,
  placePinnedGroups,
  threadGroupIcons,
  threadGroupCollapsed,
  threadGroups,
  threadGroupPullRequestCount,
  pinnedThreadsByGroup,
  threadGroupPinTargets,
} from "./threadGroups.ts";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type ThreadGroup,
  sameThreadGroup,
  isListedThreadLineage,
  isOrchestrationV2WorkActive,
  type OrchestrationV2Subagent,
  isProviderNativeSubagentThread,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { foldSearchQuery } from "@t3tools/shared/paletteSearch";
import * as DateTime from "effect/DateTime";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";
import { mSource, msg, type M } from "gt-i18n";

import { scopedThreadKey } from "../environment/scoped.ts";
import { errorDisplayMessage } from "../errors/translatable.ts";
import { formatCompactRelativeElapsed, relativeTimeElapsedMs } from "../relativeTime.ts";
import { resolveThreadProviderStack, type EnvironmentThreadShell } from "./models.ts";
import { createInboxReturnTracker } from "./threadInbox.ts";
import { canMarkThreadUnread } from "./threadSelection.ts";
import { threadLimitRecoveryOwnsSnooze } from "./threadExecution.ts";
import { threadHandoffClosesComposer } from "./peerLinks.ts";
import {
  createMemoizedSectionThreadSorters,
  createMemoizedSettledThreadSorter,
  deriveThreadListShelves,
  filterVisibleThreadListThreads,
  partitionThreadList,
  resolveThreadListSection,
  searchThreadList,
  type ThreadListMessageMatches,
  type ThreadListSection,
} from "./threadList.ts";
import {
  applyPendingThreadOrder,
  reconcilePendingThreadOrder,
  type PendingThreadOrder,
  type ThreadMoveAvailability,
} from "./threadOrder.ts";
import type { ThreadListProvider } from "./threadListEnvironments.ts";
import { filterSearchableThreads, threadSearchMatchKey } from "./threadSearch.ts";
import {
  canSnooze,
  effectiveSnoozed,
  hasQueuedTurnStart,
  pickSnoozePreset,
  QUEUED_TURN_START_GRACE_MS,
  resolveSnoozePresets,
  snoozeWakeLabel,
  threadWokeAt,
  type SnoozePreset,
} from "./threadSettled.ts";
import { resolveSettledThreadTimestamp, resolveThreadActivityTimestamp } from "./threadSort.ts";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  resolveThreadListStatus,
  type ThreadListRowStatusInput,
  type ThreadListStatus,
} from "./threadStatus.ts";

/** A queued or drafted task listed above the threads; each app brings its own shape. */
export interface ThreadListPendingTask {
  readonly key: string;
}

/** A row menu entry; structurally an app's native menu action. */
export interface ThreadListMenuAction {
  readonly id?: string;
  readonly title: string;
  readonly image?: string;
}

/** An app's menu action, or a submenu the list layout groups them under. */
export type ThreadListMenuGroup<A> =
  | A
  | {
      id: string;
      title: string;
      image: string;
      subactions: ThreadListMenuGroup<A>[];
    };

export const threadListInboxReturns = createInboxReturnTracker();

export function resolveThreadListProviderStack(
  thread: Pick<EnvironmentThreadShell, "providerInstanceHistory" | "modelSelection" | "runtime">,
  providers: ReadonlyArray<ThreadListProvider> | undefined,
): ReadonlyArray<ThreadListProvider> {
  if (providers === undefined) return [];
  const stack = resolveThreadProviderStack(thread).flatMap((instanceId) => {
    const provider = providers.find((candidate) => candidate.instanceId === instanceId);
    return provider === undefined ? [] : [provider];
  });
  const currentInstanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
  return stack.at(-1)?.instanceId === currentInstanceId ? stack : [];
}

export function resolveThreadListProviderDrivers(
  thread: Pick<EnvironmentThreadShell, "providerInstanceHistory" | "modelSelection" | "runtime">,
  providers: ReadonlyArray<ThreadListProvider> | undefined,
): ReadonlyArray<string> {
  return resolveThreadListProviderStack(thread, providers).map((provider) => provider.driver);
}

export type { ThreadListStatus };
export type ThreadListSwipeAction = "archive" | "settle" | "unsettle" | "snooze" | "unsnooze";

export type ThreadListAction = "archive" | "unarchive" | "delete" | "settle" | "unsettle";
const sharedPendingActions = new Map<string, { readonly action: ThreadListAction }>();

// Settle → Un-settle → Settle must all send without releasing a pending Archive.
export function beginThreadListAction(
  threadKey: string,
  action: ThreadListAction,
  pendingActions = sharedPendingActions,
) {
  const kind = action === "unarchive" ? "archive" : action === "unsettle" ? "settle" : action;
  const key = `${kind}:${threadKey}`;
  if (pendingActions.get(key)?.action === action) return null;
  const pending = { action };
  pendingActions.set(key, pending);
  return () => {
    if (pendingActions.get(key) === pending) pendingActions.delete(key);
  };
}

export function markUnreadFailureMessage(error: unknown, m: M) {
  return error instanceof Error ? errorDisplayMessage(error, m) : null;
}

export function threadTitleDeadline(thread: EnvironmentThreadShell | null) {
  if (!thread) return null;
  const grace = resolveThreadListSnoozeGateExpiryMs(thread, {
    now: thread.latestUserMessageAt ?? "",
  });
  return grace === null ? null : grace + 1;
}

export function canSettleSnoozedThread(input: {
  readonly settledOverride: EnvironmentThreadShell["settledOverride"];
  readonly settlementSupported: boolean;
}) {
  return input.settlementSupported && input.settledOverride !== "settled";
}

export function threadTitleActions(thread: EnvironmentThreadShell, now: string) {
  if (
    thread.archivedAt !== null ||
    !isListedThreadLineage(thread.lineage) ||
    isProviderNativeSubagentThread(thread.source) ||
    threadHandoffClosesComposer(thread.handoff)
  )
    return null;

  const snoozed = effectiveSnoozed(thread, { now });
  // Pin (including Undo after Unpin) and Settle both interrupt a recovery snooze.
  if (snoozed && threadLimitRecoveryOwnsSnooze(thread, Date.parse(now)))
    return { pin: null, primary: null, snooze: false, settleSnoozed: false } as const;
  return {
    pin: thread.pinnedAt == null ? "pinThread" : "unpinThread",
    primary: snoozed
      ? "unsnoozeThread"
      : thread.settledOverride === "settled"
        ? "unsettleThread"
        : "settleThread",
    snooze: !snoozed && canSnooze(thread, { now }),
    settleSnoozed:
      snoozed &&
      canSettleSnoozedThread({
        settledOverride: thread.settledOverride,
        settlementSupported: true,
      }),
  } as const;
}

/** The list row's other actions on one thread, in the order its title menu shows them. */
export function threadTitleRowActions(
  thread: EnvironmentThreadShell,
  capabilities: Pick<ServerConfig["environment"]["capabilities"], "threadAutoSettleOptOut">,
  permitted: { readonly operate: boolean; readonly share: boolean },
) {
  if (!permitted.operate) return [];
  return [
    "rename",
    ...(canMarkThreadUnread(thread) ? (["mark-unread"] as const) : []),
    "regenerate-title",
    "copy-thread",
    "copy-thread-id",
    ...(capabilities.threadAutoSettleOptOut ? (["auto-settle"] as const) : []),
    ...(permitted.share ? (["share-guest"] as const) : []),
    "archive",
    "delete",
  ] as const;
}
export type ThreadTitleRowAction = ReturnType<typeof threadTitleRowActions>[number];

type ThreadTasks = ReadonlyArray<
  Pick<
    OrchestrationV2Subagent,
    "id" | "threadId" | "origin" | "childThreadId" | "remoteChild" | "status"
  >
>;
type ThreadLineages = ReadonlyArray<
  Pick<EnvironmentThreadShell["source"], "id" | "lineage" | "creationSource" | "activityRunStatus">
>;
type RemovalTarget = Pick<EnvironmentThreadShell, "lineage"> & {
  readonly archivedAt?: string | EnvironmentThreadShell["source"]["archivedAt"];
  readonly source?: Pick<EnvironmentThreadShell["source"], "updatedAt" | "runningSubagentCount">;
  readonly newerTaskCount?: number | undefined;
  readonly pendingBackgroundTasks?: EnvironmentThreadShell["pendingBackgroundTasks"] | undefined;
  readonly runningSubagentCount?: number | undefined;
  readonly subagents?: ThreadTasks | undefined;
  readonly environmentThreads?: () => ThreadLineages;
};

export function threadRemovalLookup(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  shells: {
    threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<RemovalTarget | null>;
    environmentThreadsAtom: (id: EnvironmentId) => Atom.Atom<ThreadLineages>;
  },
  details: {
    threadAtom: (ref: ScopedThreadRef) => Atom.Atom<{
      projection: {
        thread: Pick<RemovalTarget, "lineage" | "archivedAt">;
        subagents: ThreadTasks;
        updatedAt: DateTime.Utc;
      };
    } | null>;
  },
) {
  return (threadId: ThreadId, mode: "shell" | "cached" = "cached"): RemovalTarget | null => {
    const ref = { environmentId, threadId };
    const shell = registry.get(shells.threadShellAtom(ref));
    if (mode === "shell") return shell;
    // Archived children can lack a shell. Only read mounted details to avoid opening a stream.
    const detail = details.threadAtom(ref);
    const cached = registry.getNodes().has(detail) ? registry.get(detail)?.projection : null;
    const target = shell ?? cached?.thread;
    if (!target) return null;
    return {
      lineage: target.lineage,
      archivedAt: target.archivedAt ?? null,
      // Older servers omit the count. The client fallback of zero cannot rule out local work.
      newerTaskCount:
        cached && shell?.source && DateTime.isLessThan(cached.updatedAt, shell.source.updatedAt)
          ? shell.source.runningSubagentCount
          : undefined,
      pendingBackgroundTasks: shell?.pendingBackgroundTasks,
      runningSubagentCount: shell?.runningSubagentCount,
      subagents: cached?.subagents,
      environmentThreads: () => registry.get(shells.environmentThreadsAtom(environmentId)),
    };
  };
}

// The shell can report new work before cached details catch up. Only local app-owned tasks block Archive.
function archivesWithParent(id: ThreadId, chat: RemovalTarget) {
  if (chat.newerTaskCount != null) return chat.newerTaskCount === 0;
  const children = new Set<string>();
  let unlinked = 0;
  for (const task of chat.subagents ?? []) {
    if (task.threadId !== id || !isOrchestrationV2WorkActive(task.status)) continue;
    if (task.childThreadId !== null && task.origin === "app_owned") return false;
    if (task.childThreadId !== null) children.add(task.childThreadId);
    else if (task.remoteChild) children.add(scopedThreadKey(task.remoteChild));
    else unlinked++;
  }
  if (!chat.runningSubagentCount) return true;
  for (const agent of chat.environmentThreads?.() ?? []) {
    if (agent.lineage.parentThreadId !== id || !agent.activityRunStatus) continue;
    if (agent.lineage.relationshipToParent !== "subagent") continue;
    if (!isProviderNativeSubagentThread(agent)) return false;
    children.add(agent.id);
  }
  for (const task of chat.pendingBackgroundTasks ?? []) {
    if (task.kind !== "subagent" || task.childThreadId == null || children.has(task.childThreadId))
      continue;
    // Finished delegates may still be listed while their result awaits delivery.
    const finished = chat.subagents?.some(
      (item) =>
        item.threadId === id &&
        item.id === task.taskId &&
        !isOrchestrationV2WorkActive(item.status),
    );
    if (!finished) return false;
  }
  return children.size + unlinked === chat.runningSubagentCount;
}

// Links and merge-back can leave earlier copies of the same thread in the stack.
export function routesAfterThreadRemoval<
  Route extends { readonly name: string; readonly params?: object | undefined },
>(
  routes: readonly Route[],
  thread: ScopedThreadRef,
  action: "archive" | "delete",
  lookup: ReturnType<typeof threadRemovalLookup>,
) {
  const top = routes.at(-1);
  const target = top?.params as ScopedThreadRef | undefined;
  if (
    (top?.name !== "Thread" && top?.name !== "ThreadFiles") ||
    target?.environmentId !== thread.environmentId ||
    target.threadId !== thread.threadId
  )
    return null;
  const deletedWithParent = (lineage: RemovalTarget["lineage"]) =>
    lineage.sideChat === true || lineage.relationshipToParent === "subagent";
  // Archived ancestors missing from the list may still be named in a mounted owner's tasks.
  const cachedDescendants = () => {
    // A provider can report a child before its parent has a task record.
    const children = new Map<ThreadId, ThreadId[]>();
    const addChild = (id: ThreadId, lineage: RemovalTarget["lineage"] | undefined) => {
      const parent = lineage?.parentThreadId;
      if (!parent || !deletedWithParent(lineage)) return;
      const siblings = children.get(parent);
      if (siblings) siblings.push(id);
      else children.set(parent, [id]);
    };
    for (const { id, lineage } of lookup(thread.threadId)?.environmentThreads?.() ?? []) {
      addChild(id, lineage);
    }
    // An archived side chat can still own tasks after its row leaves the list.
    for (const route of routes) {
      const page = route.params as PageParams | undefined;
      for (const ref of [page, page?.inspector]) {
        if (ref?.environmentId === thread.environmentId && ref.threadId) {
          addChild(ref.threadId, lookup(ref.threadId)?.lineage);
        }
      }
    }
    const ids = new Set([thread.threadId]);
    for (const owner of ids) {
      for (const child of children.get(owner) ?? []) ids.add(child);
      for (const task of lookup(owner)?.subagents ?? []) {
        if (task.threadId === owner && task.childThreadId !== null) ids.add(task.childThreadId);
      }
    }
    return ids;
  };
  let descendants: Set<ThreadId> | undefined;
  const removed = (id: ThreadId) => {
    const seen = new Set<ThreadId>();
    let current = id;
    while (current !== thread.threadId) {
      if (seen.has(current)) return false;
      seen.add(current);
      const child = lookup(current);
      if (!child) {
        if (action !== "delete") return false;
        descendants ??= cachedDescendants();
        return descendants.has(current);
      }
      const { lineage } = child;
      if (!lineage.parentThreadId) return false;
      if (action === "archive") {
        if (
          child.archivedAt != null ||
          !lineage.sideChat ||
          lineage.parentThreadId !== thread.threadId
        )
          return false;
        return archivesWithParent(current, child);
      }
      if (!deletedWithParent(lineage)) return false;
      current = lineage.parentThreadId;
    }
    return true;
  };
  const appConversation = (source: ThreadId, requested: ThreadId | undefined) => {
    if (!requested) return source;
    let id: ThreadId | null = requested;
    for (let depth = 0; depth < 64 && id; depth++) {
      if (id === source) return requested;
      const shell: RemovalTarget | null = lookup(id, "shell");
      if (shell?.lineage.relationshipToParent !== "fork") break;
      id = shell.lineage.parentThreadId;
    }
    return source;
  };
  type PageParams = Partial<ScopedThreadRef> & {
    conversationThreadId?: ThreadId;
    inspector?: ScopedThreadRef & { type: string };
  };
  const remaining: Route[] = [];
  for (const route of routes) {
    const { name } = route;
    const params = route.params as PageParams | undefined;
    if (params?.environmentId === thread.environmentId && params.threadId) {
      const { threadId, conversationThreadId } = params;
      if (name === "McpApp" || name === "ThreadMcpApp") {
        // A fork can show an app whose stored tool call belongs to its ancestor.
        const conversation = appConversation(threadId, conversationThreadId);
        if (removed(conversation)) continue;
        if (action === "delete" && conversation !== threadId && removed(threadId)) continue;
      } else if (
        name.startsWith("Thread") ||
        name.startsWith("Git") ||
        name === "LinkedThread" ||
        name === "LinkedThreadFullscreen" ||
        name === "HtmlRender" ||
        name === "NativeChildWork"
      ) {
        if (removed(threadId)) continue;
      }
    }
    const preview = params?.inspector;
    if (
      (preview?.type === "thread" ||
        preview?.type === "linkedThread" ||
        preview?.type === "device") &&
      preview.environmentId === thread.environmentId &&
      removed(preview.threadId)
    )
      remaining.push({ ...route, params: { ...params, inspector: undefined } });
    else remaining.push(route);
  }
  return remaining;
}

export function threadTitleSnoozes(now: Date, presets: readonly SnoozePresetSetting[], resolve: M) {
  const shown = resolveSnoozePresets(now, { presets }, resolve);
  return shown.map(({ id, label, whenLabel }) => ({
    id,
    title: label,
    subtitle: whenLabel,
    pick: () => pickSnoozePreset({ id, shown, now: new Date(), presets, resolve })?.snoozedUntil,
  }));
}

/**
 * Presets for a row's snooze menu, read at the list's minute instead of the
 * clock: the compiler keys a row's memo on its inputs, so a clock read inside
 * it would keep the times from the row's first render.
 */
export function resolveThreadListSnoozePresets(
  input: {
    readonly secondary: "snooze" | null;
    readonly now: string;
    readonly presets: ReadonlyArray<SnoozePresetSetting> | undefined;
  },
  resolve: M = mSource,
): ReadonlyArray<SnoozePreset> {
  return input.secondary === "snooze"
    ? resolveSnoozePresets(new Date(input.now), presetOptions(input.presets), resolve)
    : [];
}

function presetOptions(presets: ReadonlyArray<SnoozePresetSetting> | undefined) {
  return presets ? { presets } : {};
}

export function resolveThreadListSnoozeMenuSelection(input: {
  readonly event: string;
  readonly displayedPresets: ReadonlyArray<SnoozePreset>;
  readonly now: Date;
  readonly presets: ReadonlyArray<SnoozePresetSetting> | undefined;
  readonly resolve?: M;
}):
  | { readonly _tag: "selected"; readonly preset: SnoozePreset }
  | { readonly _tag: "expired" }
  | { readonly _tag: "not-snooze" } {
  if (!input.event.startsWith("snooze:")) return { _tag: "not-snooze" };
  const preset = pickSnoozePreset({
    shown: input.displayedPresets,
    id: input.event.slice("snooze:".length),
    now: input.now,
    ...presetOptions(input.presets),
    resolve: input.resolve ?? mSource,
  });
  return preset ? { _tag: "selected", preset } : { _tag: "expired" };
}

export function resolveThreadListSwipeActions(input: {
  readonly variant: ThreadListVariant;
  readonly settlementSupported: boolean;
  readonly snoozeSupported: boolean;
  readonly snoozable: boolean;
  readonly snoozed?: boolean;
}): {
  readonly primary: Exclude<ThreadListSwipeAction, "snooze">;
  readonly secondary: "snooze" | null;
} {
  if (input.snoozed === true) {
    return { primary: "unsnooze", secondary: null };
  }
  const primary = input.settlementSupported
    ? input.variant === "slim"
      ? "unsettle"
      : "settle"
    : "archive";
  return {
    primary,
    secondary: input.snoozeSupported && input.snoozable ? "snooze" : null,
  };
}

export const THREAD_SWIPE_ACTIONS = [
  "settle",
  "pin",
  "copy-thread",
  "mark-unread",
  "snooze",
] as const;

export const ThreadSwipePreferences = Schema.Struct({
  full: Schema.Literals(THREAD_SWIPE_ACTIONS),
  secondary: Schema.Literals(THREAD_SWIPE_ACTIONS),
}).check(Schema.makeFilter(({ full, secondary }) => full !== secondary));
export type ThreadSwipePreferences = typeof ThreadSwipePreferences.Type;

export const DEFAULT_THREAD_SWIPES: ThreadSwipePreferences = {
  full: "settle",
  secondary: "snooze",
};

export function hasDefaultThreadSwipes(preferences: ThreadSwipePreferences) {
  return (
    preferences.full === DEFAULT_THREAD_SWIPES.full &&
    preferences.secondary === DEFAULT_THREAD_SWIPES.secondary
  );
}

export function changeThreadSwipe(
  current: ThreadSwipePreferences,
  slot: keyof ThreadSwipePreferences,
  id: string,
): ThreadSwipePreferences {
  const action = THREAD_SWIPE_ACTIONS.find((choice) => choice === id);
  if (!action || current[slot] === action) return current;
  if (slot === "secondary") {
    return action === current.full ? current : { ...current, secondary: action };
  }
  return {
    full: action,
    secondary: action === current.secondary ? current.full : current.secondary,
  };
}

export function resolveThreadSwipeButtons(
  defaults: ReturnType<typeof resolveThreadListSwipeActions>,
  preferences: ThreadSwipePreferences = DEFAULT_THREAD_SWIPES,
  thread: Pick<EnvironmentThreadShell, "pinnedAt" | "latestRun" | "runtime" | "source">,
  canOperate: boolean,
  pinningSupported: boolean,
) {
  if (defaults.primary === "unsnooze" || hasDefaultThreadSwipes(preferences)) return defaults;
  function resolve(id: ThreadSwipePreferences["full"]) {
    if (id === "settle") return defaults.primary;
    if (id === "snooze") return defaults.secondary;
    if (!canOperate) return null;
    if (id === "pin") return pinningSupported ? (thread.pinnedAt == null ? "pin" : "unpin") : null;
    if (id === "mark-unread" && !canMarkThreadUnread(thread)) return null;
    return id;
  }
  // A missing primary leaves the second button tap-only.
  return {
    primary: resolve(preferences.full),
    secondary: resolve(preferences.secondary),
  } as const;
}

function submenuOrSingle<A extends ThreadListMenuAction>(
  group: { readonly id: string; readonly title: string; readonly image: string },
  children: readonly ThreadListMenuGroup<A>[],
): ThreadListMenuGroup<A>[] {
  return children.length <= 1 ? [...children] : [{ ...group, subactions: [...children] }];
}

// Keeps row menus short on both platforms; on iOS a taller menu scrolls and
// cancels press-drag-release selection, and on Android it covers the screen.
export function layoutThreadListRowMenuActions<A extends ThreadListMenuAction>(
  input: {
    readonly direct: readonly A[];
    readonly secondary?: readonly A[];
    readonly organize?: readonly A[];
    readonly handOff?: readonly A[];
    readonly trailing?: readonly A[];
    readonly destructive?: readonly A[];
  },
  resolve: M = mSource,
): ThreadListMenuGroup<A>[] {
  const moreSubactions: ThreadListMenuGroup<A>[] = [
    ...(input.secondary ?? []),
    ...submenuOrSingle(
      {
        id: "organize-menu",
        title: resolve(
          msg({ context: "submenu of thread actions that move or arrange a thread" })`Organize`,
        ),
        image: "folder",
      },
      input.organize ?? [],
    ),
    ...submenuOrSingle(
      {
        id: "hand-off-menu",
        title: resolve(
          msg({ context: "submenu for moving a thread to another machine or person" })`Hand off`,
        ),
        image: "arrow.up.right",
      },
      input.handOff ?? [],
    ),
    ...(input.trailing ?? []),
  ];
  return [
    ...input.direct,
    ...submenuOrSingle(
      {
        id: "more",
        title: resolve(msg({ context: "menu that holds more thread actions" })`More`),
        image: "ellipsis.circle",
      },
      moreSubactions,
    ),
    ...(input.destructive ?? []),
  ];
}

export function resolveThreadListSnoozeGateExpiryMs(
  thread: Pick<
    EnvironmentThreadShell,
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
    | "latestRun"
    | "latestUserMessageAt"
    | "runtime"
  >,
  options: { readonly now: string },
): number | null {
  if (thread.hasPendingApprovals) return null;
  if (thread.pendingSubagentRequest != null) return null;
  if (!hasQueuedTurnStart(thread, options)) return null;
  const messageAtMs = Date.parse(thread.latestUserMessageAt ?? "");
  if (Number.isNaN(messageAtMs)) return null;
  return messageAtMs + QUEUED_TURN_START_GRACE_MS;
}

/** The earliest `snoozedUntil` strictly after `nowMs`, in epoch ms. */
export function nextSnoozeWakeAfter(
  threads: ReadonlyArray<{ readonly snoozedUntil?: string | null }>,
  nowMs: number,
): number | null {
  let next: number | null = null;
  for (const thread of threads) {
    if (thread.snoozedUntil == null) continue;
    const wakeAtMs = Date.parse(thread.snoozedUntil);
    if (wakeAtMs > nowMs && (next === null || wakeAtMs < next)) next = wakeAtMs;
  }
  return next;
}

// Outside search, the clock only changes list membership/order at snooze deadlines.
export function threadListLayoutTime(input: {
  readonly threads: ReadonlyArray<{ readonly snoozedUntil?: string | null }>;
  readonly now: string;
  readonly searchQuery: string;
}) {
  if (input.searchQuery !== "") return input.now;
  const nowMs = Date.parse(input.now);
  if (!Number.isFinite(nowMs)) return input.now;
  let previousWakeAt: number | undefined;
  let nextWakeAt: number | undefined;
  for (const thread of input.threads) {
    if (thread.snoozedUntil == null) continue;
    const wakeAt = Date.parse(thread.snoozedUntil);
    if (!Number.isFinite(wakeAt)) continue;
    if (wakeAt <= nowMs) previousWakeAt = Math.max(previousWakeAt ?? wakeAt, wakeAt);
    else nextWakeAt = Math.min(nextWakeAt ?? wakeAt, wakeAt);
  }
  return new Date(previousWakeAt ?? (nextWakeAt === undefined ? 0 : nextWakeAt - 1)).toISOString();
}

export { hasUnseenCompletion as threadHasUnseenCompletion };

export function resolveThreadListWokeAt(
  thread: EnvironmentThreadShell,
  options: { readonly now: string },
): string | null {
  // Older servers cannot persist an acknowledgement.
  if (thread.lastVisitedAt === undefined || thread.settledOverride === "settled") return null;
  const wokeAt = threadWokeAt(thread, options);
  if (wokeAt === null) return null;
  const wokeAtMs = Date.parse(wokeAt);
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt ?? "");
  return !Number.isNaN(wokeAtMs) && (Number.isNaN(lastVisitedAtMs) || lastVisitedAtMs < wokeAtMs)
    ? wokeAt
    : null;
}

export { resolveThreadListStatus, resolveThreadListRowStatus };

/** The minute snooze menus resolve their times against. */
export function threadListMinute(now: string) {
  return `${now.slice(0, 16)}:00.000Z`;
}

// Shared by getThreadListOrderedSection and the layout so a shell update sorts each section once.
let sortSectionsReusingLast:
  | ReturnType<typeof createMemoizedSectionThreadSorters<EnvironmentThreadShell>>
  | undefined;

export function getThreadListOrderedSection(input: {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly section: "pinned" | "active";
  readonly pendingOrder?: PendingThreadOrder | null;
  readonly now: string;
  readonly delegatedUnderParent?: ReadonlySet<string>;
  readonly queuedThreadKeys?: ReadonlySet<string>;
}): EnvironmentThreadShell[] {
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const visible = filterVisibleThreadListThreads(input.threads, {
    delegatedUnderParent: input.delegatedUnderParent,
  });
  const pinned: EnvironmentThreadShell[] = [];
  const active: EnvironmentThreadShell[] = [];
  for (const thread of visible) {
    const snoozed = effectiveSnoozed(thread, { now: input.now });
    const settled =
      thread.settledOverride === "settled" &&
      queuedThreadKeys?.has(`${thread.environmentId}:${thread.id}`) !== true;
    const section = resolveThreadListSection({ snoozed, settled, pinned: thread.pinnedAt != null });
    if (section === "pinned") pinned.push(thread);
    else if (section === "active") active.push(thread);
  }
  // Unpinned members of a pinned group list under Pinned and hold no place of their own.
  placePinnedGroups([...pinned], active);
  const threads = input.section === "pinned" ? pinned : active;
  sortSectionsReusingLast ??= createMemoizedSectionThreadSorters<EnvironmentThreadShell>();
  const ordered =
    input.section === "pinned"
      ? sortSectionsReusingLast.pinned(threads)
      : sortSectionsReusingLast.active(threads, visible);
  const pending =
    input.pendingOrder?.section === input.section
      ? reconcilePendingThreadOrder(input.pendingOrder, ordered)
      : null;
  // Moves plan against the visible order, which keeps group members together.
  return [
    ...adjacentGroupMembers(
      applyPendingThreadOrder(ordered, input.section, pending),
      input.section !== "pinned",
    ),
  ];
}

export type ThreadListVariant = "card" | "slim" | "folder";
export type ProjectFolderDot = "attention" | "failed" | "unread" | "working";

export const PROJECT_FOLDER_PREVIEW_COUNT = 6;

export interface ThreadListProjectFolders {
  readonly groups: ReadonlyArray<{
    readonly key: string;
    readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
    readonly keepEmpty?: boolean;
  }>;
  readonly collapsedKeys: ReadonlySet<string>;
  readonly showAllKeys: ReadonlySet<string>;
}

export interface ThreadListProjectFolder {
  readonly key: string;
  readonly collapsed: boolean;
  readonly startIndex: number;
  readonly rowCount: number;
  readonly hiddenCount: number;
  readonly dot: ProjectFolderDot | null;
  readonly canShowLess: boolean;
}

export function resolveProjectFolderDot(
  threads: ReadonlyArray<ThreadListRowStatusInput>,
): ProjectFolderDot | null {
  let hasFailed = false;
  let hasUnread = false;
  let hasWorking = false;
  for (const thread of threads) {
    const status = resolveThreadListRowStatus(thread);
    if (
      status === "input" ||
      status === "action" ||
      status === "approval" ||
      status === "request" ||
      status === "limited"
    )
      return "attention";
    if (status === "failed") hasFailed = true;
    else if (status === "ready" && hasUnseenCompletion(thread)) hasUnread = true;
    else if (status === "working" || status === "preparing" || status === "waiting")
      hasWorking = true;
  }
  return hasFailed ? "failed" : hasWorking ? "working" : hasUnread ? "unread" : null;
}

/** Group active threads into boring-mode project folders and slice each folder's preview. */
function buildProjectFolderSections(input: {
  readonly projectFolders: ThreadListProjectFolders;
  readonly activeThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly startIndex: number;
  readonly selectedThreadKey: string | null;
}): {
  readonly folders: ThreadListProjectFolder[];
  readonly visibleThreads: EnvironmentThreadShell[];
} {
  const { groups, collapsedKeys, showAllKeys } = input.projectFolders;
  const groupIndexByProject = new Map<string, number>();
  groups.forEach((group, index) => {
    for (const ref of group.memberProjectRefs) {
      groupIndexByProject.set(`${ref.environmentId}:${ref.projectId}`, index);
    }
  });
  const buckets = groups.map((): EnvironmentThreadShell[] => []);
  for (const thread of input.activeThreads) {
    const idx = groupIndexByProject.get(`${thread.environmentId}:${thread.projectId}`);
    if (idx !== undefined) buckets[idx]!.push(thread);
  }
  const folders: ThreadListProjectFolder[] = [];
  const visibleThreads: EnvironmentThreadShell[] = [];
  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index]!;
    const threads = buckets[index]!;
    if (threads.length === 0 && !group.keepEmpty) continue;
    const collapsed = collapsedKeys.has(group.key);
    const showAll = !collapsed && showAllKeys.has(group.key);
    const previewCount = collapsed ? 0 : PROJECT_FOLDER_PREVIEW_COUNT;
    const tail = threads.slice(previewCount);
    const isSelected = (thread: EnvironmentThreadShell) =>
      `${thread.environmentId}:${thread.id}` === input.selectedThreadKey;
    const hidden = tail.filter((thread) => !isSelected(thread));
    const listsAll = showAll || hidden.length === 0;
    const shown = listsAll
      ? threads
      : [...threads.slice(0, previewCount), ...tail.filter(isSelected)];
    const hiddenThreads = listsAll ? [] : hidden;
    folders.push({
      key: group.key,
      collapsed,
      startIndex: input.startIndex + visibleThreads.length,
      rowCount: shown.length,
      hiddenCount: hiddenThreads.length,
      dot: resolveProjectFolderDot(hiddenThreads),
      canShowLess: showAll && hidden.length > 0,
    });
    visibleThreads.push(...shown);
  }
  return { folders, visibleThreads };
}

export interface ThreadListGroupHeading {
  /** `group:<section>:<group id>`; a group with threads in two sections has a heading in each. */
  readonly key: string;
  readonly group: ThreadGroup;
  readonly section: ThreadListSection;
  readonly count: number;
  /** The shelf lists only some of the group's loaded threads, so the count reads "3+". */
  readonly partial: boolean;
  readonly collapsed: boolean;
  /** The group holds the selected thread. */
  readonly active: boolean;
  /** Only while collapsed: the most urgent state among the group's threads. */
  readonly dot: ProjectFolderDot | null;
  readonly pullRequestCount: number;
  /** Every thread under a Snoozed heading wakes at this time. */
  readonly sharedWakeAt: string | null;
  /** The machines of the threads under the heading, sorted. */
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  /** `<environment id>:<thread id>` of the threads under the heading, also while collapsed. */
  readonly threadKeys: ReadonlyArray<string>;
}

export type ThreadGroupHeadingAction = "pin" | "settle" | "snooze" | "wake";

export type ThreadGroupHeadingActionPlan =
  | {
      readonly kind: "pin" | "unpin" | "settle" | "unsettle" | "snooze" | "unsnooze";
      readonly threads: ReadonlyArray<EnvironmentThreadShell>;
    }
  /** A thread under the heading cannot snooze yet, so the group keeps its threads together. */
  | {
      readonly kind: "cannot-snooze";
      readonly thread: EnvironmentThreadShell;
      /** Why, for the alert. */
      readonly reason: string;
    };

// The order canSnooze checks in: what waits on the user, then a guest's message, then a turn starting.
function snoozeBlockedReason(thread: EnvironmentThreadShell) {
  const request = thread.source?.pendingRuntimeRequest;
  if (
    thread.hasPendingApprovals ||
    thread.pendingSubagentRequest != null ||
    (request != null && request.kind !== "user_input")
  ) {
    return msg("This thread is waiting on you. Respond to the pending request before snoozing it.");
  }
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return msg("A guest sent this thread a message. Review it before snoozing the thread.");
  }
  return msg("This thread is still starting a turn. Try again once it's running.");
}

/** Which of a group heading's menu items this connection may use on every machine under it. */
export function threadGroupHeadingPermissions(input: {
  readonly heading: Pick<ThreadListGroupHeading, "environmentIds">;
  readonly canOperate: (environmentId: EnvironmentId) => boolean;
  /** Settle, snooze and their undo, which a triage-only connection may also do. */
  readonly canTriage: (environmentId: EnvironmentId) => boolean;
  readonly pinningEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly settlementEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds: ReadonlySet<EnvironmentId>;
}) {
  const every = (allowed: (environmentId: EnvironmentId) => boolean) =>
    input.heading.environmentIds.every(allowed);
  return {
    canEdit: every(input.canOperate),
    canPin: every((id) => input.canOperate(id) && input.pinningEnvironmentIds.has(id)),
    canSettle: every((id) => input.canTriage(id) && input.settlementEnvironmentIds.has(id)),
    canSnooze: every((id) => input.canTriage(id) && input.snoozeEnvironmentIds.has(id)),
  };
}

/**
 * What a group heading's menu item does to the current threads under it, as the web sidebar's
 * group menu does: Pin and Settle turn into Unpin and Reopen in their own sections.
 */
export function resolveThreadGroupHeadingAction(input: {
  readonly heading: Pick<ThreadListGroupHeading, "section" | "group" | "threadKeys">;
  readonly action: ThreadGroupHeadingAction;
  /** Every loaded thread shell. */
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly now: string;
}): ThreadGroupHeadingActionPlan {
  const { heading, action } = input;
  const byKey = new Map<string, EnvironmentThreadShell>(
    input.threads.map((thread) => [`${thread.environmentId}:${thread.id}`, thread]),
  );
  // In the heading's order, so pinning keeps the group's order. The keys date from the last
  // render, so a thread that has since left the group is dropped.
  const members = heading.threadKeys.flatMap((key) => {
    const thread = byKey.get(key);
    return thread?.group?.id === heading.group.id ? [thread] : [];
  });
  switch (action) {
    case "pin":
      return {
        kind: heading.section === "pinned" ? "unpin" : "pin",
        threads: threadGroupPinTargets(
          { section: heading.section, groupId: heading.group.id },
          members,
          pinnedThreadsByGroup(input.threads),
        ),
      };
    case "settle":
      return { kind: heading.section === "settled" ? "unsettle" : "settle", threads: members };
    case "wake":
      return { kind: "unsnooze", threads: members };
    case "snooze": {
      const blocked = members.find((thread) => !canSnooze(thread, { now: input.now }));
      return blocked
        ? { kind: "cannot-snooze", thread: blocked, reason: snoozeBlockedReason(blocked) }
        : { kind: "snooze", threads: members };
    }
  }
}

export interface ThreadListGroupHeadingPlacement {
  /** Lists before `items[index]`, or last in its section when no row of the section follows. */
  readonly index: number;
  readonly heading: ThreadListGroupHeading;
}

export function threadGroupHeadingsEqual(a: ThreadListGroupHeading, b: ThreadListGroupHeading) {
  return (
    a.key === b.key &&
    sameThreadGroup(a.group, b.group) &&
    a.count === b.count &&
    a.partial === b.partial &&
    a.collapsed === b.collapsed &&
    a.active === b.active &&
    a.dot === b.dot &&
    a.pullRequestCount === b.pullRequestCount &&
    a.sharedWakeAt === b.sharedWakeAt &&
    a.environmentIds.join("\n") === b.environmentIds.join("\n") &&
    a.threadKeys.join("\n") === b.threadKeys.join("\n")
  );
}

/**
 * Headings for the groups in one section's rows, and the rows left once collapsed groups hide
 * theirs. A collapsed group still lists the selected thread. `loaded` is every loaded thread of
 * the shelf when `threads` shows part of it.
 */
function layoutThreadGroupSection(input: {
  readonly groupIcons: ReturnType<typeof threadGroupIcons>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly loaded?: ReadonlyArray<EnvironmentThreadShell>;
  readonly section: ThreadListSection;
  /** The list index of the section's first row. */
  readonly startIndex: number;
  readonly toggledGroupKeys: ReadonlySet<string> | undefined;
  readonly selectedThreadKey: string | null;
}) {
  const { threads, section } = input;
  const groups = threadGroups(threads);
  const headings: ThreadListGroupHeadingPlacement[] = [];
  const ends = new Set<EnvironmentThreadShell>();
  const activeIds = new Set<string>();
  if (groups.size === 0) return { threads, outlines: null, headings, ends, activeIds };
  const loadedGroups =
    input.loaded === undefined || input.loaded === threads ? null : threadGroups(input.loaded);
  const outlines = threadGroupRows(threads);
  const shown: EnvironmentThreadShell[] = [];
  const collapsedIds = new Set<string>();
  for (const thread of threads) {
    const key = `${thread.environmentId}:${thread.id}`;
    const group = thread.group;
    if (!group) {
      shown.push(thread);
      continue;
    }
    const members = groups.get(group.id);
    if (members) {
      groups.delete(group.id);
      const collapsed = threadGroupCollapsed(section, group.id, input.toggledGroupKeys);
      if (collapsed) collapsedIds.add(group.id);
      const wake = members[0]!.snoozedUntil ?? null;
      const selected = members.find(
        (member) => `${member.environmentId}:${member.id}` === input.selectedThreadKey,
      );
      const last = collapsed ? selected : members.at(-1);
      if (last) ends.add(last);
      if (selected) activeIds.add(group.id);
      const icon = input.groupIcons.get(group.id);
      headings.push({
        index: input.startIndex + shown.length,
        heading: {
          key: `group:${section}:${group.id}`,
          group: icon ? { ...group, icon } : group,
          section,
          count: members.length,
          partial: (loadedGroups?.get(group.id)?.length ?? 0) > members.length,
          collapsed,
          active: selected !== undefined,
          dot: collapsed ? resolveProjectFolderDot(members) : null,
          pullRequestCount: threadGroupPullRequestCount(members),
          sharedWakeAt:
            section === "snoozed" && members.every((member) => member.snoozedUntil === wake)
              ? wake
              : null,
          environmentIds: [...new Set(members.map((member) => member.environmentId))].sort(),
          threadKeys: members.map((member) => `${member.environmentId}:${member.id}`),
        },
      });
    }
    if (!collapsedIds.has(group.id) || key === input.selectedThreadKey) shown.push(thread);
  }
  return { threads: shown, outlines, headings, ends, activeIds };
}

export interface ThreadListItem {
  readonly outline?: ThreadGroupRow | undefined;
  /** The last row its group's heading lists. */
  readonly groupEnd?: boolean;
  /** Its group holds the selected thread. */
  readonly groupActive?: boolean;
  readonly thread: EnvironmentThreadShell;
  readonly variant: ThreadListVariant;
  readonly snoozed: boolean;
  readonly pinned: boolean;
  readonly wokeAt: string | null;
  readonly isLast: boolean;
}

export interface ThreadListLayout {
  readonly items: ThreadListItem[];
  readonly projectFolders?: ReadonlyArray<ThreadListProjectFolder> | null;
  readonly hiddenSettledCount: number;
  /** The settled rows the shelf may list, before its visible limit. */
  readonly listedSettledThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly workingCount: number;
  readonly workingShelfHeaderIndex: number | null;
  readonly snoozedCount: number;
  readonly snoozedShelfHeaderIndex: number | null;
  readonly settledCount: number;
  readonly settledShelfHeaderIndex: number | null;
  /** Arm a timeout here to repartition at snooze expiry rather than the next minute tick. */
  readonly nextSnoozeWakeAt: string | null;
  /** Threads listed only because their messages match the search. */
  readonly contentOnlyThreadKeys: ReadonlySet<string>;
  /** In list order. */
  readonly groupHeadings?: ReadonlyArray<ThreadListGroupHeadingPlacement>;
}

export interface ThreadListGroupListItem {
  readonly type: "list-group";
  readonly key: string;
  readonly heading: ThreadListGroupHeading;
  readonly sharedWakeLabelText: string | undefined;
}

export interface ThreadListThreadRow {
  readonly type: "list-thread";
  readonly key: string;
  readonly item: ThreadListItem;
  readonly snoozeWakeLabelText: string | undefined;
  readonly timeLabel: string;
  readonly showTrailingDivider: boolean;
  /** Include queued state in item equality; outbox writes do not update thread shells. */
  readonly hasQueuedMessages: boolean;
  readonly reorderSupported: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
}

export interface ThreadListPendingListItem<
  P extends ThreadListPendingTask = ThreadListPendingTask,
> {
  readonly type: "list-pending";
  readonly key: string;
  readonly pendingTask: P;
  readonly showPendingDivider: boolean;
  readonly showTrailingDivider: boolean;
}

export interface ThreadListWorkingShelfListItem {
  readonly type: "list-working-shelf";
  readonly key: "list-working-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

export interface ThreadListSnoozedShelfListItem {
  readonly type: "list-snoozed-shelf";
  readonly key: "list-snoozed-shelf";
  readonly count: number;
  readonly expanded: boolean;
  /** Include disabled state in item equality; recycled cells ignore render-closure updates. */
  readonly disabled: boolean;
}

export interface ThreadListSettledShelfListItem {
  readonly type: "list-settled-shelf";
  readonly key: "list-settled-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

export interface ThreadListProjectFolderListItem {
  readonly type: "list-project-folder";
  readonly key: string;
  readonly folderKey: string;
  readonly collapsed: boolean;
  readonly hiddenCount: number;
  readonly dot: ProjectFolderDot | null;
  readonly disabled: boolean;
}

export interface ThreadListProjectFolderMoreListItem {
  readonly type: "list-project-folder-more";
  readonly key: string;
  readonly folderKey: string;
  readonly hiddenCount: number;
}

export type ThreadListRowItem<P extends ThreadListPendingTask = ThreadListPendingTask> =
  | ThreadListThreadRow
  | ThreadListGroupListItem
  | ThreadListPendingListItem<P>
  | ThreadListProjectFolderListItem
  | ThreadListProjectFolderMoreListItem
  | ThreadListWorkingShelfListItem
  | ThreadListSnoozedShelfListItem
  | ThreadListSettledShelfListItem;

function spliceProjectFolderListItems<Item>(
  threadItems: ReadonlyArray<Item>,
  activeEnd: number,
  folders: ReadonlyArray<ThreadListProjectFolder>,
  shelfDisabled: boolean,
): Array<Item | ThreadListProjectFolderListItem | ThreadListProjectFolderMoreListItem> {
  const out: Array<Item | ThreadListProjectFolderListItem | ThreadListProjectFolderMoreListItem> =
    threadItems.slice(0, folders[0]?.startIndex ?? activeEnd);
  for (const folder of folders) {
    out.push({
      type: "list-project-folder",
      key: `list-project-folder:${folder.key}`,
      folderKey: folder.key,
      collapsed: folder.collapsed,
      hiddenCount: folder.hiddenCount,
      dot: folder.dot,
      disabled: shelfDisabled,
    });
    out.push(...threadItems.slice(folder.startIndex, folder.startIndex + folder.rowCount));
    if ((!folder.collapsed && folder.hiddenCount > 0) || folder.canShowLess) {
      out.push({
        type: "list-project-folder-more",
        key: `list-project-folder-more:${folder.key}`,
        folderKey: folder.key,
        hiddenCount: folder.collapsed ? 0 : folder.hiddenCount,
      });
    }
  }
  return out;
}

function projectFolderListItemsAreEqual(
  previous: { readonly type: string },
  item: ThreadListProjectFolderListItem | ThreadListProjectFolderMoreListItem,
): boolean {
  if (item.type === "list-project-folder") {
    const prev = previous as ThreadListProjectFolderListItem;
    return (
      prev.type === "list-project-folder" &&
      prev.folderKey === item.folderKey &&
      prev.collapsed === item.collapsed &&
      prev.hiddenCount === item.hiddenCount &&
      prev.dot === item.dot &&
      prev.disabled === item.disabled
    );
  }
  const prev = previous as ThreadListProjectFolderMoreListItem;
  return (
    prev.type === "list-project-folder-more" &&
    prev.folderKey === item.folderKey &&
    prev.hiddenCount === item.hiddenCount
  );
}

/**
 * Interleaves group headings with the thread rows of one or more adjacent sections, the rows
 * at `start` up to `end` of `rows`. Headings of other sections are left out.
 */
function withThreadGroupHeadings<Row>(
  rows: ReadonlyArray<Row>,
  start: number,
  end: number,
  headings: ReadonlyArray<ThreadListGroupHeadingPlacement>,
  sections: ReadonlyArray<ThreadListSection>,
  toItem: (heading: ThreadListGroupHeading) => ThreadListGroupListItem,
): Array<Row | ThreadListGroupListItem> {
  const listed = headings.filter((placement) => sections.includes(placement.heading.section));
  if (listed.length === 0) return rows.slice(start, end);
  const out: Array<Row | ThreadListGroupListItem> = [];
  let next = 0;
  for (let index = start; index <= end; index += 1) {
    while (next < listed.length && listed[next]!.index <= index) {
      out.push(toItem(listed[next]!.heading));
      next += 1;
    }
    if (index < end) out.push(rows[index]!);
  }
  return out;
}

/** Compare rebuilt items by content so minute ticks and partition runs do not re-render every mounted row. */
export function threadListRowsAreEqual<P extends ThreadListPendingTask>(
  previous: ThreadListRowItem<P>,
  item: ThreadListRowItem<P>,
): boolean {
  switch (item.type) {
    case "list-thread":
      return (
        previous.type === "list-thread" &&
        previous.key === item.key &&
        previous.item.thread === item.item.thread &&
        groupRowsEqual(previous.item.outline, item.item.outline) &&
        previous.item.groupEnd === item.item.groupEnd &&
        previous.item.groupActive === item.item.groupActive &&
        previous.item.variant === item.item.variant &&
        previous.item.snoozed === item.item.snoozed &&
        previous.item.pinned === item.item.pinned &&
        previous.item.wokeAt === item.item.wokeAt &&
        previous.snoozeWakeLabelText === item.snoozeWakeLabelText &&
        previous.timeLabel === item.timeLabel &&
        previous.showTrailingDivider === item.showTrailingDivider &&
        previous.hasQueuedMessages === item.hasQueuedMessages &&
        previous.reorderSupported === item.reorderSupported &&
        previous.canMoveUp === item.canMoveUp &&
        previous.canMoveDown === item.canMoveDown
      );
    case "list-group":
      return (
        previous.type === "list-group" &&
        previous.sharedWakeLabelText === item.sharedWakeLabelText &&
        threadGroupHeadingsEqual(previous.heading, item.heading)
      );
    case "list-pending":
      return (
        previous.type === "list-pending" &&
        previous.key === item.key &&
        previous.pendingTask === item.pendingTask &&
        previous.showPendingDivider === item.showPendingDivider &&
        previous.showTrailingDivider === item.showTrailingDivider
      );
    case "list-project-folder":
    case "list-project-folder-more":
      return projectFolderListItemsAreEqual(previous, item);
    case "list-working-shelf":
      return (
        previous.type === "list-working-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "list-snoozed-shelf":
      return (
        previous.type === "list-snoozed-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "list-settled-shelf":
      return (
        previous.type === "list-settled-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
  }
}

// Shells are replaced on change, so a shell's status checks and parsed label time stay valid.
const threadTimeLabelSources = new WeakMap<
  EnvironmentThreadShell,
  {
    readonly variant: ThreadListVariant;
    readonly snoozed: boolean;
    readonly timestamp: number | null;
  }
>();

/** The epoch ms a row's time label counts from, or null when its status replaces the label. */
function threadTimeLabelTimestamp(
  thread: EnvironmentThreadShell,
  variant: ThreadListVariant,
  snoozed: boolean,
): number | null {
  const cached = threadTimeLabelSources.get(thread);
  if (cached?.variant === variant && cached.snoozed === snoozed) return cached.timestamp;
  const timestamp =
    variant !== "slim" &&
    (resolveThreadListRowStatus(thread) !== "ready" || hasUnseenCompletion(thread))
      ? null
      : Date.parse(
          (variant === "slim" && !snoozed ? resolveSettledThreadTimestamp(thread) : null) ??
            resolveThreadActivityTimestamp(thread) ??
            thread.createdAt,
        );
  threadTimeLabelSources.set(thread, { variant, snoozed, timestamp });
  return timestamp;
}

/**
 * Resolves row time labels for one list build. Rows share few distinct elapsed times, so each
 * is translated once per resolver; make a new one per build so the clock and language stay current.
 */
function createThreadListTimeLabelResolver(resolve: M) {
  const elapsedLabels = new Map<number, string>();
  return (item: ThreadListItem, showSnoozeWakeLabel: boolean): string => {
    if (showSnoozeWakeLabel || (item.variant !== "slim" && item.wokeAt !== null)) return "";
    const timestamp = threadTimeLabelTimestamp(item.thread, item.variant, item.snoozed);
    if (timestamp === null) return "";
    const elapsedMs = relativeTimeElapsedMs(timestamp);
    if (elapsedMs === null) return "";
    let label = elapsedLabels.get(elapsedMs);
    if (label === undefined) {
      label = formatCompactRelativeElapsed(elapsedMs, resolve);
      elapsedLabels.set(elapsedMs, label);
    }
    return label;
  };
}

export function buildThreadListRowItems<P extends ThreadListPendingTask>(input: {
  readonly items: ReadonlyArray<ThreadListItem>;
  readonly pendingTasks: ReadonlyArray<P>;
  readonly projectFolders?: ThreadListLayout["projectFolders"];
  readonly workingCount?: number;
  readonly workingShelfExpanded?: boolean;
  readonly workingShelfHeaderIndex?: number | null;
  readonly snoozedCount?: number;
  readonly snoozedShelfExpanded?: boolean;
  readonly snoozedShelfHeaderIndex?: number | null;
  readonly settledCount?: number;
  readonly settledShelfExpanded?: boolean;
  readonly settledShelfHeaderIndex?: number | null;
  readonly snoozeLabelNow?: string;
  /** Rows report `reorderSupported` only when the app passes these. */
  readonly pinReorderEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly activeReorderEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly workingShelfEnabled?: boolean;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  readonly moveAvailability?: ReadonlyMap<string, ThreadMoveAvailability>;
  readonly shelfPreferencesLoading?: boolean;
  readonly groupHeadings?: ThreadListLayout["groupHeadings"];
  readonly resolve?: M;
}): ThreadListRowItem<P>[] {
  const resolve = input.resolve ?? mSource;
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const headings = input.groupHeadings ?? [];
  // A Snoozed heading that shows one wake time for its rows replaces their own labels.
  const sharedWakeGroups = new Set(
    headings.flatMap(({ heading }) => (heading.sharedWakeAt !== null ? [heading.group.id] : [])),
  );
  const timeLabel = createThreadListTimeLabelResolver(resolve);
  const threadItems = input.items.map((item): ThreadListRowItem<P> => {
    const snoozeWakeLabelText =
      item.snoozed &&
      item.thread.snoozedUntil != null &&
      input.snoozeLabelNow !== undefined &&
      !(item.thread.group && sharedWakeGroups.has(item.thread.group.id))
        ? snoozeWakeLabel(item.thread.snoozedUntil, { now: input.snoozeLabelNow }, resolve)
        : undefined;
    const move =
      item.variant === "card"
        ? input.moveAvailability?.get(`${item.thread.environmentId}:${item.thread.id}`)
        : undefined;
    const reorderSupported =
      !item.snoozed &&
      (item.pinned
        ? input.pinReorderEnvironmentIds?.has(item.thread.environmentId) === true
        : input.workingShelfEnabled !== true &&
          input.activeReorderEnvironmentIds?.has(item.thread.environmentId) === true);
    return {
      type: "list-thread",
      key: `list-thread:${item.thread.environmentId}:${item.thread.id}`,
      item,
      snoozeWakeLabelText,
      timeLabel: timeLabel(item, snoozeWakeLabelText !== undefined),
      showTrailingDivider: false,
      hasQueuedMessages:
        queuedThreadKeys?.has(`${item.thread.environmentId}:${item.thread.id}`) === true,
      reorderSupported,
      canMoveUp: move?.canMoveUp === true,
      canMoveDown: move?.canMoveDown === true,
    };
  });
  const pendingItems = input.pendingTasks.map((pendingTask, index): ThreadListRowItem<P> => ({
    type: "list-pending",
    key: `list-${pendingTask.key}`,
    pendingTask,
    showPendingDivider: index === 0,
    showTrailingDivider: false,
  }));
  const workingCount = input.workingCount ?? 0;
  const workingShelfHeaderIndex = input.workingShelfHeaderIndex ?? null;
  const snoozedCount = input.snoozedCount ?? 0;
  const snoozedShelfHeaderIndex = input.snoozedShelfHeaderIndex ?? null;
  const settledCount = input.settledCount ?? 0;
  const settledShelfHeaderIndex = input.settledShelfHeaderIndex ?? null;
  const snoozedEnd = settledShelfHeaderIndex ?? threadItems.length;
  const workingEnd = snoozedShelfHeaderIndex ?? snoozedEnd;
  const activeEnd = workingShelfHeaderIndex ?? workingEnd;
  const shelfDisabled = input.shelfPreferencesLoading === true;
  const toGroupItem = (heading: ThreadListGroupHeading): ThreadListGroupListItem => ({
    type: "list-group",
    key: `list-${heading.key}`,
    heading,
    sharedWakeLabelText:
      heading.sharedWakeAt !== null && input.snoozeLabelNow !== undefined
        ? snoozeWakeLabel(heading.sharedWakeAt, { now: input.snoozeLabelNow }, resolve)
        : undefined,
  });
  const section = (start: number, end: number, sections: ReadonlyArray<ThreadListSection>) =>
    withThreadGroupHeadings(threadItems, start, end, headings, sections, toGroupItem);
  const folders = input.projectFolders;
  // Folders list only the active section, whose rows have no headings.
  const pinnedEnd = folders?.[0]?.startIndex ?? activeEnd;
  const result: ThreadListRowItem<P>[] = [
    ...pendingItems,
    ...(folders != null
      ? [
          ...section(0, pinnedEnd, ["pinned"]),
          ...spliceProjectFolderListItems(threadItems, activeEnd, folders, shelfDisabled).slice(
            pinnedEnd,
          ),
        ]
      : section(0, activeEnd, ["pinned", "active"])),
  ];
  if (workingShelfHeaderIndex !== null && workingCount > 0) {
    result.push({
      type: "list-working-shelf",
      key: "list-working-shelf",
      count: workingCount,
      expanded: input.workingShelfExpanded === true,
      disabled: shelfDisabled,
    });
    result.push(...section(workingShelfHeaderIndex, workingEnd, ["working"]));
  }
  if (snoozedShelfHeaderIndex !== null && snoozedCount > 0) {
    result.push({
      type: "list-snoozed-shelf",
      key: "list-snoozed-shelf",
      count: snoozedCount,
      expanded: input.snoozedShelfExpanded === true,
      disabled: shelfDisabled,
    });
    result.push(...section(snoozedShelfHeaderIndex, snoozedEnd, ["snoozed"]));
  }
  if (settledShelfHeaderIndex !== null && settledCount > 0) {
    result.push({
      type: "list-settled-shelf",
      key: "list-settled-shelf",
      count: settledCount,
      expanded: input.settledShelfExpanded !== false,
      disabled: shelfDisabled,
    });
    result.push(...section(settledShelfHeaderIndex, threadItems.length, ["settled"]));
  }
  return result.map((entry, index) => {
    if (entry.type !== "list-thread" && entry.type !== "list-pending") return entry;
    const next = result[index + 1];
    const showTrailingDivider =
      next?.type === "list-thread" || (next?.type === "list-pending" && !next.showPendingDivider);
    return showTrailingDivider === entry.showTrailingDivider
      ? entry
      : { ...entry, showTrailingDivider };
  });
}

// threadList.ts re-exports this module and is the entry apps import, so this module runs first:
// nothing imported from it may be read until a function here is called.
let sortSettledThreadsReusingLast:
  | ReturnType<typeof createMemoizedSettledThreadSorter<EnvironmentThreadShell>>
  | undefined;

const NO_CONTENT_ONLY_KEYS: ReadonlySet<string> = new Set();

export function buildThreadListItems(input: {
  readonly pendingOrder?: PendingThreadOrder | null;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }> | null;
  readonly delegatedUnderParent?: ReadonlySet<string>;
  readonly searchQuery: string;
  readonly messageMatches?: ThreadListMessageMatches;
  /** Titles a search also matches, by `environmentId:projectId`; leave scratch projects out. */
  readonly projectTitleByKey?: ReadonlyMap<string, string>;
  readonly environmentLabelById?: ReadonlyMap<EnvironmentId, string>;
  readonly settledLimit?: number;
  readonly now: string;
  readonly workingShelfEnabled?: boolean;
  readonly workingShelfExpanded?: boolean;
  readonly projectFolders?: ThreadListProjectFolders | null;
  readonly isWorking?: (thread: EnvironmentThreadShell) => boolean;
  readonly inboxReturnAt?: (thread: EnvironmentThreadShell) => number | undefined;
  readonly snoozedShelfExpanded?: boolean;
  readonly settledShelfExpanded?: boolean;
  readonly selectedThreadKey?: string | null;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  /** Whether the shelf may list a settled row yet; older settled rows load in pages. */
  readonly isListedSettled?: (thread: EnvironmentThreadShell) => boolean;
  /** Settled threads in scope that are not local (older settled threads not loaded). */
  readonly unloadedSettledCount?: number;
  /** Groups toggled away from how their section starts (see threadGroupCollapseKey). */
  readonly toggledGroupKeys?: ReadonlySet<string>;
}): ThreadListLayout {
  const now = input.now;
  const pending =
    input.pendingOrder == null
      ? null
      : reconcilePendingThreadOrder(
          input.pendingOrder,
          getThreadListOrderedSection({
            ...input,
            section: input.pendingOrder.section,
            pendingOrder: null,
          }),
        );
  const scopedProjectKeys = input.projectRefs
    ? new Set(input.projectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`))
    : null;
  const projectFolders = input.projectFolders ?? null;
  const workingShelfEnabled = input.workingShelfEnabled === true && projectFolders === null;
  sortSettledThreadsReusingLast ??= createMemoizedSettledThreadSorter<EnvironmentThreadShell>();
  sortSectionsReusingLast ??= createMemoizedSectionThreadSorters<EnvironmentThreadShell>();
  const partition = partitionThreadList({
    threads: input.threads,
    now,
    environmentId: input.environmentId,
    scopedProjectKeys,
    delegatedUnderParent: input.delegatedUnderParent,
    queuedThreadKeys: input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined,
    workingShelfEnabled,
    sortActiveBySend: projectFolders !== null,
    isWorking: input.isWorking,
    inboxReturnAt: input.inboxReturnAt,
    sortSettled: sortSettledThreadsReusingLast,
    sortSections: sortSectionsReusingLast,
  });

  if (foldSearchQuery(input.searchQuery).length > 0) {
    // Searching lists every match across shelves, in the order the palette and
    // the web sidebar use. Each row keeps its shelf's look.
    const { projectTitleByKey, environmentLabelById } = input;
    const { results, contentMatches } = searchThreadList(
      filterSearchableThreads(partition.searchableThreads),
      input.searchQuery,
      input.messageMatches,
      Date.parse(now),
      {
        ...(projectTitleByKey === undefined
          ? {}
          : {
              projectTitleOf: (thread) =>
                projectTitleByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null,
            }),
        ...(environmentLabelById === undefined
          ? {}
          : {
              environmentLabelOf: (thread) =>
                environmentLabelById.get(thread.environmentId) ?? null,
            }),
      },
    );
    const contentOnlyThreadKeys = new Set(
      contentMatches.map((thread) =>
        threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
      ),
    );
    const slim = new Set([...partition.snoozedThreads, ...partition.settledThreads]);
    const snoozedThreads = new Set(partition.snoozedThreads);
    const pinnedThreads = new Set(partition.pinnedThreads);
    return {
      items: results.map((thread, index) => ({
        thread,
        variant: slim.has(thread) ? "slim" : "card",
        snoozed: snoozedThreads.has(thread),
        // A pinned group brings its unpinned members into Pinned.
        pinned: pinnedThreads.has(thread) && thread.pinnedAt != null,
        wokeAt: slim.has(thread) ? null : resolveThreadListWokeAt(thread, { now }),
        isLast: index === results.length - 1,
      })),
      hiddenSettledCount: 0,
      listedSettledThreads: [],
      workingCount: 0,
      workingShelfHeaderIndex: null,
      snoozedCount: 0,
      snoozedShelfHeaderIndex: null,
      settledCount: 0,
      settledShelfHeaderIndex: null,
      nextSnoozeWakeAt: partition.nextSnoozeWakeAt,
      contentOnlyThreadKeys,
    };
  }

  // A pending reorder can split a group, so its members are put back together.
  const orderedPinned = adjacentGroupMembers(
    applyPendingThreadOrder(partition.pinnedThreads, "pinned", pending),
  );
  const orderedActive =
    projectFolders !== null || workingShelfEnabled
      ? partition.activeThreads
      : adjacentGroupMembers(
          applyPendingThreadOrder(partition.activeThreads, "active", pending),
          true,
        );
  const selectedThreadKey = input.selectedThreadKey ?? null;
  const shelves = deriveThreadListShelves({
    workingThreads: partition.workingThreads,
    snoozedThreads: partition.snoozedThreads,
    settledThreads: partition.settledThreads,
    workingShelfExpanded: input.workingShelfExpanded === true,
    snoozedShelfExpanded: input.snoozedShelfExpanded === true,
    settledShelfExpanded: input.settledShelfExpanded !== false,
    workingRouteThreadKey: selectedThreadKey,
    parkedRouteThreadKey: selectedThreadKey,
    settledLimit: input.settledLimit ?? Number.POSITIVE_INFINITY,
    isListedSettled: input.isListedSettled,
    unloadedSettledCount: input.unloadedSettledCount,
  });

  const items: ThreadListItem[] = [];
  const groupHeadings: ThreadListGroupHeadingPlacement[] = [];
  const groupIcons = threadGroupIcons(input.threads);
  const push = (
    section: ThreadListSection,
    listed: ReadonlyArray<EnvironmentThreadShell>,
    shape: Pick<ThreadListItem, "variant" | "snoozed" | "pinned">,
    loaded: ReadonlyArray<EnvironmentThreadShell> | null = listed,
  ) => {
    // A closed shelf keeps only the open thread. Its group cannot expand until the shelf opens.
    const grouped =
      loaded === null || shape.variant === "folder"
        ? { threads: listed, outlines: null, headings: [], ends: null, activeIds: null }
        : layoutThreadGroupSection({
            threads: listed,
            groupIcons,
            loaded,
            section,
            startIndex: items.length,
            toggledGroupKeys: input.toggledGroupKeys,
            selectedThreadKey,
          });
    groupHeadings.push(...grouped.headings);
    for (const thread of grouped.threads) {
      items.push({
        thread,
        outline: grouped.outlines?.get(thread),
        ...(grouped.ends?.has(thread) ? { groupEnd: true } : {}),
        ...(thread.group && grouped.activeIds?.has(thread.group.id) ? { groupActive: true } : {}),
        ...shape,
        // A pinned group brings its unpinned members into Pinned.
        pinned: shape.pinned && thread.pinnedAt != null,
        wokeAt: shape.variant !== "slim" ? resolveThreadListWokeAt(thread, { now }) : null,
        isLast: false,
      });
    }
  };
  push("pinned", orderedPinned, { variant: "card", snoozed: false, pinned: true });
  let folders: ThreadListProjectFolder[] | null = null;
  if (projectFolders !== null) {
    const built = buildProjectFolderSections({
      projectFolders,
      activeThreads: orderedActive,
      startIndex: items.length,
      selectedThreadKey,
    });
    folders = built.folders;
    push("active", built.visibleThreads, { variant: "folder", snoozed: false, pinned: false });
  } else {
    push("active", orderedActive, { variant: "card", snoozed: false, pinned: false });
  }
  const workingShelfHeaderIndex = shelves.workingCount > 0 ? items.length : null;
  push(
    "working",
    shelves.visibleWorkingThreads,
    { variant: "card", snoozed: false, pinned: false },
    input.workingShelfExpanded ? partition.workingThreads : null,
  );
  const snoozedShelfHeaderIndex = shelves.snoozedCount > 0 ? items.length : null;
  push(
    "snoozed",
    shelves.visibleSnoozedThreads,
    { variant: "slim", snoozed: true, pinned: false },
    input.snoozedShelfExpanded ? partition.snoozedThreads : null,
  );
  const settledShelfHeaderIndex = shelves.settledCount > 0 ? items.length : null;
  push(
    "settled",
    shelves.renderedSettledThreads,
    { variant: "slim", snoozed: false, pinned: false },
    input.settledShelfExpanded !== false ? partition.settledThreads : null,
  );
  const last = items.at(-1);
  if (last) {
    items[items.length - 1] = { ...last, isLast: true };
  }
  return {
    items,
    projectFolders: folders,
    hiddenSettledCount: shelves.hiddenSettledCount,
    listedSettledThreads: shelves.listedSettledThreads,
    workingCount: shelves.workingCount,
    workingShelfHeaderIndex,
    snoozedCount: shelves.snoozedCount,
    snoozedShelfHeaderIndex,
    settledCount: shelves.settledCount,
    settledShelfHeaderIndex,
    nextSnoozeWakeAt: partition.nextSnoozeWakeAt,
    contentOnlyThreadKeys: NO_CONTENT_ONLY_KEYS,
    groupHeadings,
  };
}
