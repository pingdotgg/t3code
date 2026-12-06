import { msg } from "gt-react-native";
import { hasUnseenRunFailure, threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  resolveThreadConnectionStatus,
  resolveThreadProviderStack,
} from "@t3tools/client-runtime/state/models";
import {
  threadSearchMatchKey,
  threadSearchSubject,
} from "@t3tools/client-runtime/state/thread-search";
import { foldSearchQuery, rankSearchItems, scoreThreadSearch } from "@t3tools/shared/paletteSearch";
import {
  sortActiveThreadsByOrderKey,
  resolveThreadActivityTimestamp,
  sortPinnedThreadsByOrderKey,
} from "@t3tools/client-runtime/state/thread-sort";
import {
  buildBotTree,
  findThreadBot,
  resolveGroupMembers,
  type BotFolderGroup,
  type EnvironmentBot,
  type EnvironmentBotFolder,
} from "@t3tools/client-runtime/state/bots";
import {
  isGroupBot,
  isListedThreadLineage,
  type Bot,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts";
import type { MenuAction } from "@react-native-menu/menu";

import type { ThreadListProvider } from "../../state/thread-list-environments";
import type { ThreadMoveAvailability } from "./threadOrder";

import { scopedProjectKey } from "../../lib/scopedEntities";
import { relativeTime } from "../../lib/time";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import { m, type MessageResolver } from "../../i18n/messages";

import {
  applyPendingThreadOrder,
  reconcilePendingThreadOrder,
  type PendingThreadOrder,
} from "./threadOrder";

export function resolveThreadListV2ProviderStack(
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

export type ThreadListV2Status =
  | "connecting"
  | "reconnecting"
  | "offline"
  | "approval"
  | "input"
  | "request"
  | "working"
  | "waiting"
  | "failed"
  | "limited"
  | "ready";
// Nested keeps iOS menus short: UIKit scrolls a taller menu, and that scroll
// cancels press-drag-release selection.
export function layoutThreadListV2RowMenuActions(
  input: {
    readonly nested: boolean;
    readonly direct: readonly MenuAction[];
    readonly reorder: readonly MenuAction[];
    readonly pin: readonly MenuAction[];
    readonly secondary: readonly MenuAction[];
  },
  resolve: MessageResolver = m,
): MenuAction[] {
  if (!input.nested) {
    return [...input.direct, ...input.reorder, ...input.pin, ...input.secondary];
  }
  return [
    ...input.direct,
    ...input.pin,
    {
      id: "more",
      title: resolve(msg({ context: "menu that holds more thread actions" })`More`),
      image: "ellipsis.circle",
      subactions: [
        ...(input.reorder.length > 1
          ? [
              {
                id: "arrange-menu",
                title: resolve(msg({ context: "submenu for reordering threads" })`Arrange`),
                image: "arrow.up.arrow.down",
                subactions: [...input.reorder],
              },
            ]
          : input.reorder),
        ...input.secondary,
      ],
    },
  ];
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

// Outside search, the clock only changes the list at snooze deadlines, where rows show Woke.
export function threadListV2LayoutTime(input: {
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

export function threadHasUnseenCompletion(
  thread: Pick<EnvironmentThreadShell, "latestRun" | "lastVisitedAt">,
): boolean {
  const completedAt = thread.latestRun?.completedAt;
  if (!completedAt) return false;
  const status = thread.latestRun?.status;
  if (status === "interrupted" || status === "cancelled") return false;
  const completedAtMs = Date.parse(completedAt);
  if (Number.isNaN(completedAtMs)) return false;
  if (!thread.lastVisitedAt) return false;
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(lastVisitedAtMs)) return true;
  return completedAtMs > lastVisitedAtMs;
}

export function resolveThreadListV2WokeAt(
  thread: EnvironmentThreadShell,
  options: { readonly now: string },
): string | null {
  // Older servers cannot persist an acknowledgement.
  if (thread.lastVisitedAt === undefined || thread.settledOverride === "settled") return null;
  const wokeAt = threadWokeAt(thread, options);
  const wokeAtMs = Date.parse(wokeAt ?? "");
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt ?? "");
  return !Number.isNaN(wokeAtMs) && (Number.isNaN(lastVisitedAtMs) || lastVisitedAtMs < wokeAtMs)
    ? wokeAt
    : null;
}

export function resolveThreadListV2Status(
  thread: Pick<
    EnvironmentThreadShell,
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
    | "pendingGuestMessageCount"
    | "runtime"
    | "blockedOnThreadWait"
    | "connectionPhase"
    | "pendingBackgroundTasks"
    | "remoteWorking"
  >,
): ThreadListV2Status {
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return "approval";
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return "input";
  }
  // A guest is waiting on the owner; the agent's own requests come first.
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return "request";
  }
  const connectionStatus = resolveThreadConnectionStatus(thread);
  if (connectionStatus !== null) return connectionStatus;
  if (thread.runtime?.status === "running" && thread.blockedOnThreadWait === true) {
    return "waiting";
  }
  if (
    thread.runtime !== null &&
    ["preparing", "queued", "starting", "running", "waiting"].includes(thread.runtime.status)
  ) {
    return "working";
  }
  if (thread.runtime?.status === "idle") {
    return "waiting";
  }
  if (thread.remoteWorking) return "working";
  if (thread.runtime?.status === "failed") {
    return thread.runtime.lastErrorClass === "usage_limit" ? "limited" : "failed";
  }
  return "ready";
}

export function threadListV2RowAccessibilityLabel(
  input: {
    readonly title: string;
    readonly woke: boolean;
    readonly statusLabel: string | undefined;
    readonly timeLabel: string;
    readonly providerNameLabel: string | null;
    readonly hasQueuedMessages: boolean;
    readonly regeneratingTitle: boolean;
  },
  resolve: MessageResolver = m,
): string {
  // Mirrors the row's meta line: Woke, else its status, else the time.
  const meta = input.woke
    ? resolve(msg({ context: "thread came back from snooze" })`Woke`)
    : (input.statusLabel ?? input.timeLabel);
  return [
    input.title,
    meta,
    input.providerNameLabel,
    input.hasQueuedMessages ? resolve(msg("messages queued to send")) : null,
    input.regeneratingTitle ? resolve(msg("regenerating title")) : null,
  ]
    .filter((part) => part !== null)
    .join(", ");
}

/** Row status: a failure the user has already opened settles to ready, like Done. */
export function resolveThreadListV2RowStatus(
  thread: Parameters<typeof resolveThreadListV2Status>[0] &
    Pick<EnvironmentThreadShell, "latestRun" | "lastVisitedAt">,
): ThreadListV2Status {
  const status = resolveThreadListV2Status(thread);
  // A runtime failure without a failed run has nothing to date it, so it stays.
  if (status !== "failed" || thread.latestRun?.status !== "failed") return status;
  return hasUnseenRunFailure(thread) ? status : "ready";
}

function isListedThread(thread: EnvironmentThreadShell): boolean {
  return thread.archivedAt === null && isListedThreadLineage(thread.lineage);
}

export function getThreadListV2OrderedSection(input: {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly section: "pinned" | "active";
  readonly pendingOrder?: PendingThreadOrder | null;
}): EnvironmentThreadShell[] {
  const threads = input.threads.filter(
    (thread) =>
      isListedThread(thread) && (thread.pinnedAt != null) === (input.section === "pinned"),
  );
  const ordered =
    input.section === "pinned"
      ? sortPinnedThreadsByOrderKey(threads)
      : sortActiveThreadsByOrderKey(threads);
  const pending =
    input.pendingOrder?.section === input.section
      ? reconcilePendingThreadOrder(input.pendingOrder, ordered)
      : null;
  return applyPendingThreadOrder(ordered, input.section, pending);
}

export interface ThreadListV2Item {
  readonly thread: EnvironmentThreadShell;
  readonly pinned: boolean;
  readonly wokeAt: string | null;
  readonly isLast: boolean;
}

export interface ThreadListV2LayoutGroup {
  readonly id: "pinned" | "threads";
  readonly count: number;
  /** The index in `items` of the group's first thread, where its header goes. */
  readonly headerIndex: number;
}

export interface ThreadListV2Layout {
  readonly items: ThreadListV2Item[];
  /** Empty while searching: results list by rank, not by group. */
  readonly groups: ReadonlyArray<ThreadListV2LayoutGroup>;
  /** Threads listed only because their messages match the search. */
  readonly contentOnlyThreadKeys: ReadonlySet<string>;
}

export interface ThreadListV2ThreadListItem {
  readonly type: "v2-thread";
  readonly key: string;
  readonly item: ThreadListV2Item;
  readonly timeLabel: string;
  readonly showTrailingDivider: boolean;
  /** Include queued state in item equality; outbox writes do not update thread shells. */
  readonly hasQueuedMessages: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
}

export interface ThreadListV2PendingListItem {
  readonly type: "v2-pending";
  readonly key: string;
  readonly pendingTask: PendingNewTask;
  readonly showPendingDivider: boolean;
  readonly showTrailingDivider: boolean;
}

export interface ThreadListV2GroupHeaderListItem {
  readonly type: "v2-group-header";
  readonly key: string;
  readonly label: string;
  /** Threads under a thread group's header; null under a bot heading. */
  readonly count: number | null;
  /** An assignment's heading, which stands over its folders' headings. */
  readonly prominent: boolean;
}

export interface ThreadListV2BotListItem {
  readonly type: "v2-bot";
  readonly key: string;
  readonly entry: EnvironmentBot;
  /** A group chat's members that are still bots; null for a single bot. */
  readonly members: readonly Bot[] | null;
  /** The bot's ongoing chat; null until one starts. */
  readonly chat: EnvironmentThreadShell | null;
  readonly timeLabel: string;
  readonly unread: boolean;
}

export type ThreadListV2ListItem =
  | ThreadListV2ThreadListItem
  | ThreadListV2PendingListItem
  | ThreadListV2GroupHeaderListItem
  | ThreadListV2BotListItem;

/** Compare rebuilt items by content so minute ticks and partition runs do not re-render every mounted row. */
export function threadListV2ListItemsAreEqual(
  previous: ThreadListV2ListItem,
  item: ThreadListV2ListItem,
): boolean {
  switch (item.type) {
    case "v2-thread":
      return (
        previous.type === "v2-thread" &&
        previous.key === item.key &&
        previous.item.thread === item.item.thread &&
        previous.item.pinned === item.item.pinned &&
        previous.item.wokeAt === item.item.wokeAt &&
        previous.timeLabel === item.timeLabel &&
        previous.showTrailingDivider === item.showTrailingDivider &&
        previous.hasQueuedMessages === item.hasQueuedMessages &&
        previous.canMoveUp === item.canMoveUp &&
        previous.canMoveDown === item.canMoveDown
      );
    case "v2-pending":
      return (
        previous.type === "v2-pending" &&
        previous.key === item.key &&
        previous.pendingTask === item.pendingTask &&
        previous.showPendingDivider === item.showPendingDivider &&
        previous.showTrailingDivider === item.showTrailingDivider
      );
    case "v2-group-header":
      return (
        previous.type === "v2-group-header" &&
        previous.key === item.key &&
        previous.label === item.label &&
        previous.count === item.count &&
        previous.prominent === item.prominent
      );
    case "v2-bot":
      return (
        previous.type === "v2-bot" &&
        previous.key === item.key &&
        previous.entry.bot === item.entry.bot &&
        previous.chat === item.chat &&
        previous.timeLabel === item.timeLabel &&
        previous.unread === item.unread &&
        (previous.members ?? []).length === (item.members ?? []).length &&
        (previous.members ?? []).every((member, index) => member === item.members?.[index])
      );
  }
}

function resolveThreadListV2ItemTimeLabel(
  item: ThreadListV2Item,
  nowMs: number | undefined,
  resolve: MessageResolver,
): string {
  const { thread } = item;
  if (
    resolveThreadListV2RowStatus(thread) !== "ready" ||
    item.wokeAt !== null ||
    threadHasUnseenCompletion(thread)
  )
    return "";
  return relativeTime(resolveThreadActivityTimestamp(thread) ?? thread.createdAt, nowMs, resolve);
}

export interface ThreadListV2Assignment {
  readonly key: string;
  readonly title: string;
  readonly folders: readonly BotFolderGroup[];
}

/** The bots a list shows above its threads, unfiled first, then by assignment and folder. */
export interface ThreadListV2Bots {
  /** Every bot in the list's environments; a group's members resolve against these. */
  readonly all: readonly EnvironmentBot[];
  readonly unfiled: readonly EnvironmentBot[];
  readonly assignments: readonly ThreadListV2Assignment[];
}

const NO_BOTS: ThreadListV2Bots = { all: [], unfiled: [], assignments: [] };

/**
 * None while the list searches. A project filter keeps only its assignments. An assignment whose
 * project the list cannot title (archived, removed, or out of scope) is left out.
 */
export function listThreadListV2Bots(input: {
  readonly bots: readonly EnvironmentBot[];
  readonly folders: readonly EnvironmentBotFolder[];
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }> | null;
  /** Assignment headings, by scoped project key. */
  readonly projectTitles: ReadonlyMap<string, string>;
  readonly searchQuery: string;
}): ThreadListV2Bots {
  if (input.searchQuery.trim() !== "") return NO_BOTS;
  const inEnvironment = <T extends { readonly environmentId: EnvironmentId }>(
    entries: readonly T[],
  ) =>
    input.environmentId === null
      ? entries
      : entries.filter((entry) => entry.environmentId === input.environmentId);
  const all = inEnvironment(input.bots);
  const tree = buildBotTree(inEnvironment(input.folders), all);
  const projectKeys = input.projectRefs
    ? new Set(input.projectRefs.map((ref) => scopedProjectKey(ref.environmentId, ref.projectId)))
    : null;
  const assignments = [...tree.foldersByProject].flatMap(
    ([key, folders]): ThreadListV2Assignment[] => {
      const title = input.projectTitles.get(key);
      if (title === undefined || (projectKeys !== null && !projectKeys.has(key))) return [];
      return [{ key, title, folders }];
    },
  );
  const unfiled = projectKeys === null ? tree.unfiled : [];
  if (unfiled.length === 0 && assignments.length === 0) return NO_BOTS;
  return { all, unfiled, assignments };
}

function buildThreadListV2BotItems(input: {
  readonly bots: ThreadListV2Bots;
  readonly chats: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly nowMs: number | undefined;
  readonly resolve: MessageResolver;
}): ThreadListV2ListItem[] {
  const toRow = (entry: EnvironmentBot): ThreadListV2BotListItem => {
    const chat = input.chats.get(entry.key) ?? null;
    return {
      type: "v2-bot",
      key: `v2-bot:${entry.key}`,
      entry,
      members: isGroupBot(entry.bot) ? resolveGroupMembers(input.bots.all, entry) : null,
      chat,
      timeLabel: chat === null ? "" : relativeTime(chat.updatedAt, input.nowMs, input.resolve),
      unread: chat !== null && threadHasUnseenCompletion(chat),
    };
  };
  const heading = (key: string, label: string, prominent: boolean) => ({
    type: "v2-group-header" as const,
    key,
    label,
    count: null,
    prominent,
  });
  // Unfiled bots go first: listed after a heading, they would read as part of its folder.
  return [
    ...input.bots.unfiled.map(toRow),
    ...input.bots.assignments.flatMap((assignment): ThreadListV2ListItem[] => [
      heading(`v2-bot-assignment:${assignment.key}`, assignment.title, true),
      ...assignment.folders.flatMap((group): ThreadListV2ListItem[] => [
        heading(`v2-bot-folder:${group.folder.key}`, group.folder.folder.name, false),
        ...group.bots.map(toRow),
      ]),
    ]),
  ];
}

export function buildThreadListV2ListItems(input: {
  readonly items: ReadonlyArray<ThreadListV2Item>;
  readonly pendingTasks: ReadonlyArray<PendingNewTask>;
  readonly groups?: ReadonlyArray<ThreadListV2LayoutGroup>;
  /** Bots listed above everything else; see `listThreadListV2Bots`. */
  readonly bots?: ThreadListV2Bots;
  /** Each bot's ongoing chat by bot key; see `resolveBotChats`. */
  readonly botChats?: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  readonly moveAvailability?: ReadonlyMap<string, ThreadMoveAvailability>;
  /** The clock that row time labels age against; defaults to the current time. */
  readonly now?: string;
  readonly resolve?: MessageResolver;
}): ThreadListV2ListItem[] {
  const resolve = input.resolve ?? m;
  const nowMs = input.now === undefined ? undefined : Date.parse(input.now);
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const threadItems = input.items.map((item): ThreadListV2ThreadListItem => {
    const threadKey = `${item.thread.environmentId}:${item.thread.id}`;
    const move = item.pinned ? input.moveAvailability?.get(threadKey) : undefined;
    return {
      type: "v2-thread",
      key: `v2-thread:${threadKey}`,
      item,
      timeLabel: resolveThreadListV2ItemTimeLabel(item, nowMs, resolve),
      showTrailingDivider: false,
      hasQueuedMessages: queuedThreadKeys?.has(threadKey) === true,
      canMoveUp: move?.canMoveUp === true,
      canMoveDown: move?.canMoveDown === true,
    };
  });
  const botItems = buildThreadListV2BotItems({
    bots: input.bots ?? NO_BOTS,
    chats: input.botChats ?? new Map(),
    nowMs,
    resolve,
  });
  const result: ThreadListV2ListItem[] = input.pendingTasks.map(
    (pendingTask, index): ThreadListV2ListItem => ({
      type: "v2-pending",
      key: `v2-${pendingTask.key}`,
      pendingTask,
      showPendingDivider: index === 0,
      showTrailingDivider: false,
    }),
  );
  // A lone group needs no heading unless bots list above it.
  const groups = botItems.length > 0 || (input.groups?.length ?? 0) > 1 ? (input.groups ?? []) : [];
  let next = 0;
  for (const group of groups) {
    result.push(...threadItems.slice(next, group.headerIndex));
    next = Math.max(next, group.headerIndex);
    result.push({
      type: "v2-group-header",
      key: `v2-group:${group.id}`,
      label:
        group.id === "pinned"
          ? resolve(msg({ context: "thread list section" })`Pinned`)
          : resolve(msg({ context: "thread list section" })`Threads`),
      count: group.count,
      prominent: false,
    });
  }
  result.push(...threadItems.slice(next));
  return [
    ...botItems,
    ...result.map((entry, index) => {
      if (entry.type !== "v2-thread" && entry.type !== "v2-pending") return entry;
      const following = result[index + 1];
      const showTrailingDivider =
        following?.type === "v2-thread" ||
        (following?.type === "v2-pending" && !following.showPendingDivider);
      return showTrailingDivider === entry.showTrailingDivider
        ? entry
        : { ...entry, showTrailingDivider };
    }),
  ];
}

export function buildThreadListV2Items(input: {
  readonly pendingOrder?: PendingThreadOrder | null;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }> | null;
  readonly searchQuery: string;
  readonly matchedThreadKeys?: ReadonlySet<string>;
  /** Bots whose chats list on their own rows instead of among the threads. */
  readonly bots?: readonly EnvironmentBot[];
  readonly now: string;
}): ThreadListV2Layout {
  const now = input.now;
  const query = foldSearchQuery(input.searchQuery);
  const nowMs = Date.parse(now);
  const projectKeys = input.projectRefs
    ? new Set(input.projectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`))
    : null;
  const bots = input.bots ?? [];
  const listedThreads = input.threads.filter(
    (thread) =>
      isListedThread(thread) &&
      findThreadBot(bots, thread) === null &&
      (input.environmentId === null || thread.environmentId === input.environmentId) &&
      (projectKeys === null || projectKeys.has(`${thread.environmentId}:${thread.projectId}`)),
  );
  // The same matches as the command palette, typo fallback included. Only
  // listed threads are ranked: a hidden exact match must not turn typos off.
  const rankedMatches =
    query.length > 0
      ? rankSearchItems(listedThreads, (thread, options) =>
          scoreThreadSearch(query, threadSearchSubject(thread, null), nowMs, {
            ...options,
            picks: false,
          }),
        ).map(({ item }) => item)
      : null;
  const toItem = (thread: EnvironmentThreadShell): ThreadListV2Item => ({
    thread,
    pinned: thread.pinnedAt != null,
    wokeAt: resolveThreadListV2WokeAt(thread, { now }),
    isLast: false,
  });
  const contentOnlyThreadKeys = new Set<string>();

  if (rankedMatches !== null) {
    // Searching lists every match by rank, as the palette and the web sidebar do, then threads
    // listed for their messages (and only them) in the server's order.
    const matchingThreads = new Set(rankedMatches);
    const threadByKey = new Map(
      listedThreads.map((thread) => [
        threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
        thread,
      ]),
    );
    const contentOnly = [...(input.matchedThreadKeys ?? [])].flatMap((key) => {
      const thread = threadByKey.get(key);
      if (thread === undefined || matchingThreads.has(thread)) return [];
      contentOnlyThreadKeys.add(key);
      return [thread];
    });
    const results = [...rankedMatches, ...contentOnly];
    return {
      items: results.map((thread, index) => ({
        ...toItem(thread),
        isLast: index === results.length - 1,
      })),
      groups: [],
      contentOnlyThreadKeys,
    };
  }

  if (listedThreads.length === 0) return { items: [], groups: [], contentOnlyThreadKeys };
  const pinned = listedThreads.filter((thread) => thread.pinnedAt != null);
  const unpinned = listedThreads.filter((thread) => thread.pinnedAt == null);
  const pending =
    input.pendingOrder?.section === "pinned"
      ? reconcilePendingThreadOrder(
          input.pendingOrder,
          getThreadListV2OrderedSection({ threads: input.threads, section: "pinned" }),
        )
      : null;
  const items = applyPendingThreadOrder(sortPinnedThreadsByOrderKey(pinned), "pinned", pending).map(
    toItem,
  );
  const layoutGroups: ThreadListV2LayoutGroup[] = [];
  if (pinned.length > 0) layoutGroups.push({ id: "pinned", count: pinned.length, headerIndex: 0 });
  if (unpinned.length > 0) {
    layoutGroups.push({ id: "threads", count: unpinned.length, headerIndex: items.length });
    items.push(...sortActiveThreadsByOrderKey(unpinned).map(toItem));
  }
  const last = items.at(-1);
  if (last) items[items.length - 1] = { ...last, isLast: true };
  return { items, groups: layoutGroups, contentOnlyThreadKeys };
}
