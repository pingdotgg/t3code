import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { SidebarProjectSortOrder, SidebarThreadSortOrder } from "@t3tools/contracts/settings";
import { generateSpreadPinOrderKeys, pinOrderKeyBetween } from "@t3tools/shared/pinOrderKey";
import { toSortableTimestamp } from "@t3tools/shared/threadSort";
import type { EnvironmentThreadShell } from "./models.ts";

// Vitest browser spies need statically named exports.
export {
  type ActiveOrder,
  activeOrderKeyAt,
  activeSortKeys,
  activeThreadSortKey,
  inboxActiveOrder,
  sortActiveThreadsByOrderKey,
  sortPinnedThreadsByOrderKey,
  sortWorkingThreadsBySend,
  toSortableTimestamp,
} from "@t3tools/shared/threadSort";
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
