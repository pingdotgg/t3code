import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { SidebarProjectSortOrder, SidebarThreadSortOrder } from "@t3tools/contracts/settings";
import {
  generateSpreadPinOrderKeys,
  LEADING_ORDER_TIER,
  pinOrderKeyBetween,
} from "@t3tools/shared/pinOrderKey";
import type { EnvironmentThreadShell } from "./models.ts";

export { generateSpreadPinOrderKeys, pinOrderKeyBetween } from "@t3tools/shared/pinOrderKey";

export interface ThreadSortInput {
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly latestUserMessageAt?: string | null;
  readonly latestUserAuthoredMessageAt?: string | null;
  readonly messages?: ReadonlyArray<{
    readonly createdAt: string;
    readonly role: string;
  }>;
}

export function toSortableTimestamp(iso: string | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export type SettledThreadTimestampInput = Pick<
  EnvironmentThreadShell,
  "settledAt" | "latestUserMessageAt" | "latestRun" | "updatedAt"
>;

function maxTimestampMs(current: number, iso: string | null | undefined): number {
  if (iso == null) return current;
  const parsed = toSortableTimestamp(iso);
  return parsed !== null && parsed > current ? parsed : current;
}

function resolveThreadActivityTimestampMs(
  thread: Pick<EnvironmentThreadShell, "latestUserMessageAt" | "latestRun" | "updatedAt">,
): number {
  let latestMs = maxTimestampMs(Number.NEGATIVE_INFINITY, thread.latestUserMessageAt);
  const run = thread.latestRun;
  if (run != null) {
    latestMs = maxTimestampMs(latestMs, run.requestedAt);
    latestMs = maxTimestampMs(latestMs, run.startedAt);
    latestMs = maxTimestampMs(latestMs, run.completedAt);
  }
  if (latestMs !== Number.NEGATIVE_INFINITY) return latestMs;
  return toSortableTimestamp(thread.updatedAt) ?? 0;
}

export function resolveSettledThreadTimestamp(thread: SettledThreadTimestampInput): string | null {
  if (thread.settledAt != null && toSortableTimestamp(thread.settledAt) !== null) {
    return thread.settledAt;
  }
  return resolveThreadActivityTimestamp(thread);
}

export function resolveThreadActivityTimestamp(
  thread: Pick<EnvironmentThreadShell, "latestUserMessageAt" | "latestRun" | "updatedAt">,
): string | null {
  let latest: string | null = null;
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const candidate of [
    thread.latestUserMessageAt,
    thread.latestRun?.requestedAt,
    thread.latestRun?.startedAt,
    thread.latestRun?.completedAt,
  ]) {
    const parsed = toSortableTimestamp(candidate ?? undefined);
    if (candidate != null && parsed !== null && parsed > latestMs) {
      latest = candidate;
      latestMs = parsed;
    }
  }
  if (latest !== null) return latest;
  return toSortableTimestamp(thread.updatedAt) === null ? null : thread.updatedAt;
}

export function sortSettledThreads<T extends SettledThreadTimestampInput & { readonly id: string }>(
  threads: readonly T[],
): T[] {
  const len = threads.length;
  if (len < 2) return [...threads];
  const decorated = new Array<{ readonly thread: T; readonly timestampMs: number }>(len);
  for (let i = 0; i < len; i += 1) {
    const thread = threads[i]!;
    let timestampMs: number;
    if (thread.settledAt != null) {
      const settledMs = toSortableTimestamp(thread.settledAt);
      timestampMs = settledMs !== null ? settledMs : resolveThreadActivityTimestampMs(thread);
    } else {
      timestampMs = resolveThreadActivityTimestampMs(thread);
    }
    decorated[i] = { thread, timestampMs };
  }
  decorated.sort(
    (left, right) =>
      right.timestampMs - left.timestampMs ||
      // Plain order, as the server pages ties (ids mix upper and lower case).
      (left.thread.id < right.thread.id ? -1 : left.thread.id > right.thread.id ? 1 : 0),
  );
  const result = new Array<T>(len);
  for (let i = 0; i < len; i += 1) {
    result[i] = decorated[i]!.thread;
  }
  return result;
}

function getFirstSortableTimestamp(...values: Array<string | null | undefined>): number | null {
  for (const value of values) {
    const timestamp = toSortableTimestamp(value ?? undefined);
    if (timestamp !== null) {
      return timestamp;
    }
  }

  return null;
}

function getLatestUserMessageTimestamp(thread: ThreadSortInput): number {
  // Agents also post in the user role; only what the user wrote counts. A thread
  // the user never wrote in counts from its creation; older servers omit the field.
  if (thread.latestUserAuthoredMessageAt !== undefined) {
    return (
      getFirstSortableTimestamp(
        thread.latestUserAuthoredMessageAt,
        thread.createdAt,
        thread.updatedAt,
      ) ?? Number.NEGATIVE_INFINITY
    );
  }

  if (thread.latestUserMessageAt) {
    const latestUserMessageTimestamp = toSortableTimestamp(thread.latestUserMessageAt);
    if (latestUserMessageTimestamp !== null) {
      return latestUserMessageTimestamp;
    }
  }

  let latestUserMessageTimestamp: number | null = null;

  for (const message of thread.messages ?? []) {
    if (message.role !== "user") continue;
    const messageTimestamp = toSortableTimestamp(message.createdAt);
    if (messageTimestamp === null) continue;
    latestUserMessageTimestamp =
      latestUserMessageTimestamp === null
        ? messageTimestamp
        : Math.max(latestUserMessageTimestamp, messageTimestamp);
  }

  if (latestUserMessageTimestamp !== null) {
    return latestUserMessageTimestamp;
  }

  return getFirstSortableTimestamp(thread.updatedAt, thread.createdAt) ?? Number.NEGATIVE_INFINITY;
}

export function getThreadSortTimestamp(
  thread: ThreadSortInput,
  sortOrder: SidebarThreadSortOrder | Exclude<SidebarProjectSortOrder, "manual">,
): number {
  if (sortOrder === "created_at") {
    return (
      getFirstSortableTimestamp(thread.createdAt, thread.updatedAt) ?? Number.NEGATIVE_INFINITY
    );
  }
  return getLatestUserMessageTimestamp(thread);
}

function activeThreadAnchorTimestampMs(thread: {
  readonly createdAt: string;
  readonly unsettledAt?: string | null | undefined;
}): number {
  return Math.max(
    toSortableTimestamp(thread.createdAt) ?? 0,
    toSortableTimestamp(thread.unsettledAt ?? undefined) ?? 0,
  );
}

interface ThreadSendInput {
  readonly latestUserAuthoredMessageAt?: string | null | undefined;
  readonly latestRun?: { readonly requestedAt?: string | null | undefined } | null | undefined;
}

/** When the user last wrote in this thread. Servers that do not report it fall back to the run. */
export function threadSentTimestampMs(thread: ThreadSendInput): number {
  const sentAt =
    thread.latestUserAuthoredMessageAt === undefined
      ? thread.latestRun?.requestedAt
      : thread.latestUserAuthoredMessageAt;
  return toSortableTimestamp(sentAt ?? undefined) ?? 0;
}

export function sortThreads<T extends { readonly id: string } & ThreadSortInput>(
  threads: readonly T[],
  sortOrder: SidebarThreadSortOrder,
): T[] {
  if (threads.length < 2) return [...threads];
  return threads
    .map((thread) => ({ thread, timestamp: getThreadSortTimestamp(thread, sortOrder) }))
    .sort(
      (left, right) =>
        right.timestamp - left.timestamp ||
        (left.thread.id < right.thread.id ? 1 : left.thread.id > right.thread.id ? -1 : 0),
    )
    .map(({ thread }) => thread);
}

export function getLatestThreadForProject<
  T extends {
    readonly id: string;
    readonly projectId: ProjectId;
    readonly archivedAt: string | null;
  } & ThreadSortInput,
>(threads: readonly T[], projectId: ProjectId, sortOrder: SidebarThreadSortOrder): T | null {
  let latest: T | null = null;
  let latestTimestamp = Number.NEGATIVE_INFINITY;
  for (const thread of threads) {
    if (thread.projectId !== projectId || thread.archivedAt !== null) continue;
    const timestamp = getThreadSortTimestamp(thread, sortOrder);
    if (
      latest === null ||
      timestamp > latestTimestamp ||
      (timestamp === latestTimestamp && thread.id > latest.id)
    ) {
      latest = thread;
      latestTimestamp = timestamp;
    }
  }
  return latest;
}

export function planPinnedReorder(input: {
  readonly orderedIds: readonly string[];
  /** Include retained keys from hidden rows; only orderedIds receive writes. */
  readonly keysById: ReadonlyMap<string, string | null | undefined>;
  readonly movedId: string;
  readonly writableIds?: ReadonlySet<string>;
  readonly topKey?: string | null;
}): ReadonlyArray<{ readonly id: string; readonly orderKey: string }> {
  const { orderedIds, keysById, movedId, writableIds, topKey } = input;
  const visibleIds = new Set(orderedIds);
  const reservedKeys = new Set(
    [...keysById].flatMap(([id, key]) => (!visibleIds.has(id) && key != null ? [key] : [])),
  );
  const movedIndex = orderedIds.indexOf(movedId);
  if (movedIndex === -1) return [];
  const beforeId = movedIndex > 0 ? orderedIds[movedIndex - 1] : null;
  const afterId = movedIndex < orderedIds.length - 1 ? orderedIds[movedIndex + 1] : null;
  const beforeKey = beforeId != null ? (keysById.get(beforeId) ?? null) : null;
  const afterKey = afterId != null ? (keysById.get(afterId) ?? null) : null;
  const beforeUsable = beforeId === null || beforeKey != null;
  const afterUsable = afterId === null || afterKey != null;
  const between = (before: string | null, after: string | null) => {
    const lower = before === null && topKey && (after === null || topKey < after) ? topKey : before;
    let key = pinOrderKeyBetween(lower, after);
    while (key !== null && reservedKeys.has(key)) key = pinOrderKeyBetween(key, after);
    return key;
  };
  if (beforeUsable && afterUsable) {
    const key = between(beforeKey, afterKey);
    if (key !== null) return [{ id: movedId, orderKey: key }];
  }
  // Independent environments can give their pins the same key. Split just the smaller
  // writable side of that tie, so an unrelated offline row can't block the move.
  if (writableIds && beforeKey !== null && beforeKey === afterKey) {
    const at = (index: number) => keysById.get(orderedIds[index]!) ?? null;
    let left = movedIndex - 1;
    let right = movedIndex + 1;
    while (left > 0 && at(left - 1) === beforeKey) left--;
    while (right + 1 < orderedIds.length && at(right + 1) === beforeKey) right++;
    const sides = [
      { start: left, end: movedIndex },
      { start: movedIndex, end: right },
    ];
    if (right - movedIndex < movedIndex - left) sides.reverse();
    for (const { start, end } of sides) {
      let lower = start === 0 ? null : at(start - 1);
      const upper = end + 1 === orderedIds.length ? null : at(end + 1);
      const assignments = [];
      for (let i = start; i <= end; i++) {
        const id = orderedIds[i]!;
        if (!writableIds.has(id)) break;
        const orderKey = between(lower, upper);
        if (orderKey === null) break;
        assignments.push({ id, orderKey });
        lower = orderKey;
      }
      if (assignments.length === end - start + 1) return assignments;
    }
  }
  const keys = generateSpreadPinOrderKeys(orderedIds.length + reservedKeys.size)
    .filter((key) => !reservedKeys.has(key))
    .slice(0, orderedIds.length);
  return orderedIds.flatMap((id, index) => {
    const key = keys[index]!;
    return keysById.get(id) === key ? [] : [{ id, orderKey: key }];
  });
}

export function sortPinnedThreadsByOrderKey<
  T extends {
    readonly id: string;
    readonly createdAt: string;
    readonly pinOrderKey?: string | null | undefined;
    /** Thread ids are only unique within an environment, and the pinned
        block merges environments — the tiebreak needs both parts or two
        clients could render equal-key threads in stream-arrival order. */
    readonly environmentId?: string | undefined;
  } & GroupedOrderRow,
>(threads: readonly T[]): T[] {
  if (threads.length < 2) return [...threads];
  const memberKeys = groupMemberKeys(threads, threads, (thread) => thread.pinOrderKey ?? null);
  const keyOf = (thread: T) =>
    memberKeys.has(thread) ? memberKeys.get(thread)! : (thread.pinOrderKey ?? null);
  const keyed: T[] = [];
  const keyless: T[] = [];
  const keys = new Map<T, string>();
  for (const thread of threads) {
    const key = keyOf(thread);
    if (key === null) keyless.push(thread);
    else {
      keys.set(thread, key);
      keyed.push(thread);
    }
  }
  const identityTiebreak = (left: T, right: T) =>
    left.id.localeCompare(right.id) ||
    (left.environmentId ?? "").localeCompare(right.environmentId ?? "");
  keyed.sort((left, right) => {
    const leftKey = keys.get(left)!;
    const rightKey = keys.get(right)!;
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : identityTiebreak(left, right);
  });
  const timestamps = new Map(
    keyless.map((thread) => [thread, toSortableTimestamp(thread.createdAt) ?? 0]),
  );
  // Newest first, but a group's keyless members list oldest first at its oldest member's place.
  const groupTimes = new Map<string, number>();
  for (const thread of keyless) {
    if (thread.group)
      groupTimes.set(
        thread.group.id,
        Math.min(groupTimes.get(thread.group.id) ?? Infinity, timestamps.get(thread)!),
      );
  }
  const placeOf = (thread: T) =>
    thread.group ? groupTimes.get(thread.group.id)! : timestamps.get(thread)!;
  keyless.sort(
    (left, right) =>
      placeOf(right) - placeOf(left) ||
      (left.group?.id ?? "").localeCompare(right.group?.id ?? "") ||
      timestamps.get(left)! - timestamps.get(right)! ||
      identityTiebreak(left, right),
  );
  return [...keyed, ...keyless];
}

interface GroupedOrderRow {
  readonly id: string;
  readonly environmentId?: string | undefined;
  readonly createdAt: string;
  readonly archivedAt?: string | null | undefined;
  readonly group?: { readonly id: string } | null | undefined;
}

/**
 * Keys that hold each group at its first member's place. A member without its own key lists below
 * members created before it and members moved before it was created, so a later move does not
 * drag it along. `context` adds members outside `threads`, so one that leaves does not move them.
 */
function groupMemberKeys<T extends GroupedOrderRow>(
  threads: readonly T[],
  context: readonly T[],
  /** `formedAt` is set for a group's first member: when its second member was created. */
  ownKey: (thread: T, formedAt?: number) => string | null,
  firstKey: (thread: T, formedAt: number) => string | null = ownKey,
  ownKeyAt: (thread: T) => number = () => -Infinity,
): Map<T, string | null> {
  const keys = new Map<T, string | null>();
  if (!threads.some((thread) => thread.group)) return keys;
  const rowKey = (thread: T) => `${thread.environmentId ?? ""}:${thread.id}`;
  // A listed copy wins over its context copy: it can carry an unsaved group change.
  const rows = new Map<string, T>();
  if (context !== threads) {
    for (const thread of context) {
      if (thread.group && thread.archivedAt == null) rows.set(rowKey(thread), thread);
    }
  }
  for (const thread of threads) rows.set(rowKey(thread), thread);
  const groups = new Map<string, T[]>();
  for (const thread of rows.values()) {
    if (!thread.group) continue;
    const members = groups.get(thread.group.id);
    if (members) members.push(thread);
    else groups.set(thread.group.id, [thread]);
  }
  const listed = new Set(threads);
  const createdAtMs = new Map<T, number>();
  for (const members of groups.values()) {
    let hasListed = false;
    for (const member of members) {
      if (listed.has(member)) {
        hasListed = true;
        break;
      }
    }
    if (!hasListed) continue;
    for (const member of members) {
      createdAtMs.set(member, toSortableTimestamp(member.createdAt) ?? 0);
    }
    if (members.length > 1) {
      members.sort(
        (left, right) =>
          (createdAtMs.get(left) ?? 0) - (createdAtMs.get(right) ?? 0) ||
          left.id.localeCompare(right.id) ||
          (left.environmentId ?? "").localeCompare(right.environmentId ?? ""),
      );
    }
    const first = members[0]!;
    const formedAt =
      members.length > 1 ? (createdAtMs.get(members[1]!) ?? 0) : Number.POSITIVE_INFINITY;
    const own: Array<{ readonly thread: T; readonly key: string; readonly at: number }> = [];
    const memberOwnKeys = new Array<string | null>(members.length);
    let firstHasOwn = false;
    for (let i = 0; i < members.length; i += 1) {
      const thread = members[i]!;
      const key = i === 0 ? ownKey(thread, formedAt) : ownKey(thread);
      memberOwnKeys[i] = key;
      if (key !== null) {
        if (i === 0) firstHasOwn = true;
        own.push({ thread, key, at: ownKeyAt(thread) });
      }
    }
    const firstPlace = firstHasOwn ? memberOwnKeys[0]! : firstKey(first, formedAt);
    let floor = firstPlace;
    if (firstHasOwn && floor !== null) {
      for (const row of own) {
        if (row.key < floor) floor = row.key;
      }
    }
    for (let i = 0; i < members.length; i += 1) {
      const thread = members[i]!;
      let key = i === 0 ? firstPlace : memberOwnKeys[i]!;
      // A first member with no place of its own lists like the rest: below the keyed members.
      if (key === null) {
        const threadCreatedAt = createdAtMs.get(thread) ?? 0;
        let base = floor;
        for (const row of own) {
          if (row.at < threadCreatedAt && (base === null || row.key > base)) {
            base = row.key;
          }
        }
        // "n" sorts the key just after `base`, with room on both sides for a later drop.
        key = floor = base === null ? null : `${base}n`;
      }
      if (listed.has(thread)) keys.set(thread, key);
    }
  }
  return keys;
}

const IMPLIED_KEY_WIDTH = 10;
const IMPLIED_KEY_MAX_MS = 26 ** IMPLIED_KEY_WIDTH - 1;

// Shells are immutable, so an unchanged row keeps its key while others stream updates.
const impliedKeys = new WeakMap<object, string>();

/**
 * Sort key for the Active section. A thread nobody arranged takes an implied key from its
 * anchor time or the user's last message, newest first, in a tier ahead of every arranged key.
 * A move then only writes the moved thread, even beside threads whose server is offline.
 */
export function activeThreadSortKey(
  thread: ThreadSendInput & {
    readonly createdAt: string;
    readonly unsettledAt?: string | null | undefined;
    readonly activeOrderKey?: string | null | undefined;
  },
): string {
  if (thread.activeOrderKey != null) return thread.activeOrderKey;
  const cached = impliedKeys.get(thread);
  if (cached !== undefined) return cached;
  const key = activeOrderKeyAt(
    Math.max(activeThreadAnchorTimestampMs(thread), threadSentTimestampMs(thread)),
  );
  impliedKeys.set(thread, key);
  return key;
}

export function activeOrderKeyAt(timestamp: number): string {
  let value = IMPLIED_KEY_MAX_MS - Math.min(Math.max(timestamp, 0), IMPLIED_KEY_MAX_MS);
  const c9 = 97 + (value % 26);
  value = Math.floor(value / 26);
  const c8 = 97 + (value % 26);
  value = Math.floor(value / 26);
  const c7 = 97 + (value % 26);
  value = Math.floor(value / 26);
  const c6 = 97 + (value % 26);
  value = Math.floor(value / 26);
  const c5 = 97 + (value % 26);
  value = Math.floor(value / 26);
  const c4 = 97 + (value % 26);
  value = Math.floor(value / 26);
  const c3 = 97 + (value % 26);
  value = Math.floor(value / 26);
  const c2 = 97 + (value % 26);
  value = Math.floor(value / 26);
  const c1 = 97 + (value % 26);
  value = Math.floor(value / 26);
  const c0 = 97 + (value % 26);
  // A trailing "a" leaves no room to place a thread directly above this one.
  return `${LEADING_ORDER_TIER}${String.fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8, c9)}n`;
}

type ActiveOrderRow = GroupedOrderRow &
  ThreadSendInput & {
    readonly unsettledAt?: string | null | undefined;
    readonly activeOrderKey?: string | null | undefined;
    readonly activeOrderAt?: string | null | undefined;
  };

/** How a shelf mode places Active threads. */
export interface ActiveOrder<T> {
  /** The sort key of an ungrouped thread. */
  readonly key: (thread: T) => string;
  /** The place a user gave this thread, or null when none still holds at `since`. */
  readonly arrangedKey: (thread: T, since: number) => string | null;
  /** When a group's first thread last moved up by itself before its group formed at `formedAt`. */
  readonly originAt?: (thread: T, formedAt: number) => number;
}

/**
 * When a group's first thread last moved before the group formed. The shell keeps only the latest
 * time, so one after `formedAt` hides the earlier one: this returns what `seen` recorded before,
 * or undefined. `seen` holds one entry per group seen, so it stays small.
 */
export function heldOriginAt(
  seen: Map<string, number>,
  thread: { readonly id: string; readonly environmentId?: string | undefined },
  formedAt: number,
  movedAt: number,
): number | undefined {
  // A group of one has not formed yet.
  if (formedAt === Number.POSITIVE_INFINITY) return movedAt;
  const key = `${thread.environmentId}:${thread.id}:${formedAt}`;
  if (movedAt > formedAt) return seen.get(key);
  seen.set(key, movedAt);
  return movedAt;
}

const originSends = new Map<string, number>();

const ACTIVE_ORDER: ActiveOrder<ActiveOrderRow> = {
  key: activeThreadSortKey,
  arrangedKey: (thread) => thread.activeOrderKey ?? null,
  // A client that never saw the earlier message leaves the group at its creation or reopen place.
  originAt: (thread, formedAt) =>
    heldOriginAt(originSends, thread, formedAt, threadSentTimestampMs(thread)) ?? 0,
};

/**
 * Sort keys for the Active section. A group sits at its first thread's place and does not follow
 * its members' runs or messages, or move when a member joins. Drop and move planners read these
 * keys so that they match the listed order. `context` adds the visible threads of other sections,
 * so a member that settles or snoozes still holds the group's place.
 */
export function activeSortKeys<T extends ActiveOrderRow>(
  threads: readonly T[],
  order: ActiveOrder<T> = ACTIVE_ORDER,
  context: readonly T[] = threads,
): Map<T, string> {
  // A first thread's return before its group formed supersedes a move saved before that return.
  const placedAt = (thread: T, formedAt?: number) =>
    Math.max(
      activeThreadAnchorTimestampMs(thread),
      formedAt === undefined ? 0 : (order.originAt?.(thread, formedAt) ?? 0),
    );
  const arranged = (thread: T, formedAt?: number) =>
    order.arrangedKey(thread, placedAt(thread, formedAt));
  const memberKeys = groupMemberKeys(
    threads,
    context,
    arranged,
    (thread, formedAt) =>
      arranged(thread, formedAt) ?? activeOrderKeyAt(placedAt(thread, formedAt)),
    // A key saved without a time came from before stamps; treat it as older than every member.
    (thread) => toSortableTimestamp(thread.activeOrderAt ?? undefined) ?? -Infinity,
  );
  const result = new Map<T, string>();
  for (const thread of threads) {
    result.set(thread, memberKeys.get(thread) ?? order.key(thread));
  }
  return result;
}

export function sortActiveThreadsByOrderKey<T extends ActiveOrderRow>(
  threads: readonly T[],
  order?: ActiveOrder<T>,
  context?: readonly T[],
): T[] {
  if (threads.length < 2) return [...threads];
  const keys = activeSortKeys(threads, order, context);
  return [...threads].sort((left, right) => {
    const leftKey = keys.get(left)!;
    const rightKey = keys.get(right)!;
    return (
      (leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0) ||
      left.id.localeCompare(right.id) ||
      (left.environmentId ?? "").localeCompare(right.environmentId ?? "")
    );
  });
}
