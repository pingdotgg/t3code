import {
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
  type SettledGroupMember,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { LEADING_ORDER_TIER } from "./pinOrderKey.ts";

type ShellMember = Pick<
  OrchestrationV2ThreadShell,
  "id" | "createdAt" | "lineage" | "settledOverride"
> & {
  readonly group?: { readonly id: string } | null | undefined;
};

export function settledGroupMember(
  row: ShellMember &
    Pick<
      OrchestrationV2ThreadShell,
      | "projectId"
      | "delegatedFrom"
      | "handoff"
      | "tags"
      | "unsettledAt"
      | "activeOrderKey"
      | "activeOrderAt"
    > & {
      readonly groupOrigin?: OrchestrationV2ThreadShell["groupOrigin"];
      readonly latestRunRequestedAt?: DateTime.Utc | null | undefined;
      readonly latestRunCompletedAt?: DateTime.Utc | null | undefined;
    },
): SettledGroupMember | undefined {
  if (!row.group || row.delegatedFrom || !isListedThreadLineage(row.lineage)) return undefined;
  return {
    groupId: row.group.id,
    ...(row.handoff?.state === "departed" && {
      continuesAs: { environmentId: row.handoff.environmentId, threadId: row.handoff.threadId },
    }),
    ...(row.tags?.length && { tags: row.tags }),
    projectId: row.projectId,
    ...(row.groupOrigin && { groupOrigin: row.groupOrigin }),
    ...(row.latestRunRequestedAt && {
      requestedAt: DateTime.toEpochMillis(row.latestRunRequestedAt),
    }),
    ...(row.latestRunCompletedAt && {
      completedAt: DateTime.toEpochMillis(row.latestRunCompletedAt),
    }),
    id: row.id,
    createdAt: DateTime.toEpochMillis(row.createdAt),
    ...(row.unsettledAt && { unsettledAt: DateTime.toEpochMillis(row.unsettledAt) }),
    ...(row.activeOrderKey != null && { activeOrderKey: row.activeOrderKey }),
    ...(row.activeOrderAt && { activeOrderAt: DateTime.toEpochMillis(row.activeOrderAt) }),
  };
}

// The first two local members define the origin and formation time even if settled.
// Snapshot trimming and live membership changes must agree on which rows those are.
export function shellGroupAnchors<T extends ShellMember>(
  rows: readonly T[],
  compact?: ReadonlyMap<T["id"], SettledGroupMember>,
) {
  const groups = new Map<string, { first: T; second?: T; unsettled: boolean }>();
  const earlier = (a: T, b: T) =>
    (DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt) ||
      a.id.localeCompare(b.id)) < 0;
  for (const row of rows) {
    if (!row.group || compact?.has(row.id) || !isListedThreadLineage(row.lineage)) continue;
    const group = groups.get(row.group.id);
    const unsettled = row.settledOverride !== "settled";
    if (!group) {
      groups.set(row.group.id, { first: row, unsettled });
      continue;
    }
    group.unsettled ||= unsettled;
    if (earlier(row, group.first)) {
      group.second = group.first;
      group.first = row;
    } else if (!group.second || earlier(row, group.second)) {
      group.second = row;
    }
  }
  return groups;
}

// Queue holds, releases and cancellations can expose a different run in either direction.
export function needsGroupOrigin(
  thread: OrchestrationV2ThreadShell,
  { formedAt, returnedAt, estimated }: NonNullable<OrchestrationV2ThreadShell["groupOrigin"]>,
) {
  // A request can predate formation in commit order alone. Clients cannot
  // distinguish it from a later run by timestamp.
  if (estimated || returnedAt > formedAt) return true;
  const requestedAt = thread.latestRunRequestedAt
    ? DateTime.toEpochMillis(thread.latestRunRequestedAt)
    : 0;
  const completedAt = thread.latestRunCompletedAt
    ? DateTime.toEpochMillis(thread.latestRunCompletedAt)
    : 0;
  return returnedAt !== groupReturnAt(formedAt, requestedAt, completedAt);
}

// A single-thread refresh lacks the other members needed to reconstruct a group's origin.
export function retainGroupOrigin(
  previous: OrchestrationV2ThreadShell | undefined,
  next: OrchestrationV2ThreadShell,
) {
  return previous?.groupOrigin &&
    previous.group?.id === next.group?.id &&
    !next.groupOrigin &&
    needsGroupOrigin(next, previous.groupOrigin)
    ? { ...next, groupOrigin: previous.groupOrigin }
    : next;
}

export function toSortableTimestamp(iso: string | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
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
  readonly settledGroupMembers?: readonly (SettledGroupMember & {
    readonly environmentId: string;
  })[];
  readonly activeOrderKey?: string | null | undefined;
  readonly id: string;
  readonly environmentId?: string | undefined;
  readonly createdAt: string;
  readonly archivedAt?: string | null | undefined;
  readonly group?: { readonly id: string } | null | undefined;
}

interface GroupFormation {
  readonly settledGroupMembers?: GroupedOrderRow["settledGroupMembers"];
  readonly formedAt: number;
  readonly second: Pick<GroupedOrderRow, "id" | "environmentId"> | undefined;
}

/**
 * Keys that hold each group at its first member's place. A member without its own key lists below
 * members created before it and members moved before it was created, so a later move does not
 * drag it along. `context` adds members outside `threads`, so one that leaves does not move them.
 */
function groupMemberKeys<T extends GroupedOrderRow>(
  threads: readonly T[],
  context: readonly T[],
  ownKey: (thread: T, formation?: GroupFormation) => string | null,
  firstKey: (thread: T, formation: GroupFormation) => string | null = ownKey,
  ownKeyAt: (thread: T) => number = () => -Infinity,
  activeGroups?: ReadonlyMap<string, readonly ScopedMember[]>,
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
  for (const [groupId, members] of groups) {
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
    const own: Array<{ readonly key: string; readonly at: number }> = [];
    const first = members[0]!;
    const second = members[1];
    const formation = {
      settledGroupMembers: activeGroups?.get(groupId),
      second,
      formedAt: second ? (createdAtMs.get(second) ?? 0) : Number.POSITIVE_INFINITY,
    };
    const memberOwnKeys = new Array<string | null>(members.length);
    let firstHasOwn = false;
    for (let i = 0; i < members.length; i += 1) {
      const thread = members[i]!;
      const key = i === 0 ? ownKey(thread, formation) : ownKey(thread);
      memberOwnKeys[i] = key;
      if (key !== null) {
        if (i === 0) firstHasOwn = true;
        own.push({ key, at: ownKeyAt(thread) });
      }
    }
    const firstPlace = firstHasOwn ? memberOwnKeys[0]! : firstKey(first, formation);
    let floor = firstPlace;
    if (firstHasOwn && floor !== null) {
      for (const row of own) {
        if (row.key < floor) floor = row.key;
      }
    }
    own.sort((a, b) => a.at - b.at);
    let nextMove = 0;
    const inherit = (createdAt: number): string | null => {
      while (nextMove < own.length && own[nextMove]!.at < createdAt) {
        const { key } = own[nextMove++]!;
        if (floor === null || key > floor) floor = key;
      }
      if (floor !== null) floor += "n";
      return floor;
    };
    for (const [i, thread] of members.entries()) {
      const key = (i === 0 ? firstPlace : memberOwnKeys[i]!) ?? inherit(createdAtMs.get(thread)!);
      if (listed.has(thread)) keys.set(thread, key);
    }
  }
  return keys;
}

const IMPLIED_KEY_WIDTH = 10;
const IMPLIED_KEY_MAX_MS = 26 ** IMPLIED_KEY_WIDTH - 1;

/**
 * Sort key for the Active section. A thread nobody arranged takes an implied key from its
 * anchor time, newest first, in a tier ahead of every arranged key. A move then only writes
 * the moved thread, even beside threads whose server is offline.
 */
export function activeThreadSortKey(thread: {
  readonly createdAt: string;
  readonly unsettledAt?: string | null | undefined;
  readonly activeOrderKey?: string | null | undefined;
}): string {
  if (thread.activeOrderKey != null) return thread.activeOrderKey;
  return activeOrderKeyAt(activeThreadAnchorTimestampMs(thread));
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

type ActiveOrderRow = GroupedOrderRow & {
  readonly unsettledAt?: string | null | undefined;
  readonly activeOrderAt?: string | null | undefined;
};

type Omitted = InboxOrderRow & { readonly omitted: true };
type ScopedMember = NonNullable<GroupedOrderRow["settledGroupMembers"]>[number];
const omittedRows = new WeakMap<ScopedMember, Omitted>();
function omittedRow(row: ScopedMember): Omitted {
  const cached = omittedRows.get(row);
  if (cached) return cached;
  const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));
  const member: Omitted = {
    omitted: true,
    id: row.id,
    environmentId: row.environmentId,
    group: { id: row.groupId },
    createdAt: iso(row.createdAt),
    activeOrderKey: row.activeOrderKey,
    activeOrderAt: row.activeOrderAt === undefined ? null : iso(row.activeOrderAt),
    unsettledAt: row.unsettledAt === undefined ? null : iso(row.unsettledAt),
    groupOrigin: row.groupOrigin,
    latestRun:
      row.requestedAt === undefined
        ? null
        : {
            requestedAt: iso(row.requestedAt),
            completedAt: row.completedAt === undefined ? null : iso(row.completedAt),
          },
  };
  omittedRows.set(row, member);
  return member;
}

/** How a shelf mode places Active threads. */
export interface ActiveOrder<T> {
  /** The sort key of an ungrouped thread. */
  readonly key: (thread: T) => string;
  /** The place a user gave this thread, or null when none still holds at `since`. */
  readonly arrangedKey: (thread: T | Omitted, since: number) => string | null;
  /** When a group's first thread last returned, as seen when its group formed. */
  readonly originAt?: (thread: T | Omitted, formation: GroupFormation) => number;
}

const ACTIVE_ORDER: ActiveOrder<ActiveOrderRow> = {
  key: activeThreadSortKey,
  arrangedKey: (thread) => thread.activeOrderKey ?? null,
};

// A first thread's return before its group formed supersedes a move saved before that return.
export function activeThreadPlacedAt<T extends ActiveOrderRow>(
  thread: T | Omitted,
  order: ActiveOrder<T>,
  formation?: GroupFormation,
) {
  return Math.max(
    activeThreadAnchorTimestampMs(thread),
    formation === undefined ? 0 : (order.originAt?.(thread, formation) ?? 0),
  );
}

/**
 * Sort keys for the Active section. A group sits at its first thread's place and does not follow
 * its members' runs, or move when a member joins. Drop and move planners read these keys so that
 * they match the listed order. `context` adds the visible threads of other sections, so a member
 * that settles or snoozes still holds the group's place.
 */
export function activeSortKeys<T extends ActiveOrderRow>(
  threads: readonly T[],
  order: ActiveOrder<T> = ACTIVE_ORDER,
  context: readonly T[] = threads,
): Map<T, string> {
  type Member = T | Omitted;
  const activeGroups = new Map<string, readonly ScopedMember[]>();
  let expanded: Member[] | undefined;
  for (const thread of threads) {
    const id = thread.group?.id;
    if (!id || !thread.settledGroupMembers || activeGroups.has(id)) continue;
    activeGroups.set(id, thread.settledGroupMembers);
    expanded ??= [];
    for (const row of thread.settledGroupMembers) {
      if (row.groupId !== id) continue;
      expanded.push(omittedRow(row));
    }
  }
  const arranged = (thread: Member, formation?: GroupFormation) =>
    order.arrangedKey(thread, activeThreadPlacedAt(thread, order, formation));
  const memberKeys = groupMemberKeys<Member>(
    threads,
    expanded ? [...expanded, ...context] : context,
    arranged,
    (thread, formation) =>
      arranged(thread, formation) ??
      activeOrderKeyAt(activeThreadPlacedAt(thread, order, formation)),
    (thread) => toSortableTimestamp(thread.activeOrderAt ?? undefined) ?? -Infinity,
    activeGroups,
  );
  const result = new Map<T, string>();
  for (const thread of threads) result.set(thread, memberKeys.get(thread) ?? order.key(thread));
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
      // Equal positions belong to groups even when a different member moves to the front.
      (left.group?.id ?? "").localeCompare(right.group?.id ?? "") ||
      left.id.localeCompare(right.id) ||
      (left.environmentId ?? "").localeCompare(right.environmentId ?? "")
    );
  });
}

type WorkingSortInput = GroupedOrderRow & {
  readonly latestRun: { readonly requestedAt?: string | null | undefined } | null;
  readonly latestUserAuthoredMessageAt?: string | null | undefined;
};

export function sortWorkingThreadsBySend<T extends WorkingSortInput>(threads: readonly T[]): T[] {
  const timestamps = new Map(
    threads.map((thread) => [
      thread,
      Math.max(
        toSortableTimestamp(thread.createdAt) ?? 0,
        toSortableTimestamp(
          (thread.latestUserAuthoredMessageAt === undefined
            ? thread.latestRun?.requestedAt
            : thread.latestUserAuthoredMessageAt) ?? undefined,
        ) ?? 0,
      ),
    ]),
  );
  return [...threads].sort(
    (left, right) =>
      timestamps.get(right)! - timestamps.get(left)! ||
      left.id.localeCompare(right.id) ||
      (left.environmentId ?? "").localeCompare(right.environmentId ?? ""),
  );
}

type InboxOrderRow = ActiveOrderRow & {
  readonly groupOrigin?: OrchestrationV2ThreadShell["groupOrigin"];
  readonly latestRun: {
    readonly requestedAt?: string | null | undefined;
    readonly completedAt?: string | null | undefined;
  } | null;
};

const ORDER_CLOCK_SKEW_MS = 60_000;

// Shells are immutable, so an unchanged row keeps its key while others stream updates.
const inboxKeys = new WeakMap<InboxOrderRow, { at: number | undefined; key: string }>();

function inboxThreadSortKey(thread: InboxOrderRow, observedReturnAt?: number): string {
  const cached = inboxKeys.get(thread);
  if (cached !== undefined && cached.at === observedReturnAt) return cached.key;
  const key = computeInboxThreadSortKey(thread, observedReturnAt);
  inboxKeys.set(thread, { at: observedReturnAt, key });
  return key;
}

function computeInboxThreadSortKey(thread: InboxOrderRow, observedReturnAt?: number): string {
  const returnedAt = Math.max(
    toSortableTimestamp(thread.createdAt) ?? 0,
    toSortableTimestamp(thread.unsettledAt ?? undefined) ?? 0,
    toSortableTimestamp(thread.latestRun?.requestedAt ?? undefined) ?? 0,
    toSortableTimestamp(thread.latestRun?.completedAt ?? undefined) ?? 0,
  );
  // The tracker drops an observed return when it sees a later move, so one still here is newer
  // than the move. Comparing it to the stamp would mix two clocks.
  return (
    (observedReturnAt === undefined ? arrangedInboxKey(thread, returnedAt) : null) ??
    activeOrderKeyAt(Math.max(returnedAt, observedReturnAt ?? 0))
  );
}

function arrangedInboxKey(thread: InboxOrderRow, returnedAt: number): string | null {
  const orderedAt = toSortableTimestamp(thread.activeOrderAt ?? undefined);
  return workingOrderKey(thread.activeOrderKey, orderedAt, returnedAt);
}

function workingOrderKey(
  key: string | null | undefined,
  orderedAt: number | null,
  returnedAt: number,
) {
  // No stamp: saved before Working allowed moves, or by a server too old to stamp. Sort by return.
  if (key == null || orderedAt === null || returnedAt > orderedAt) return null;
  // A midpoint above the first row can sort years into the future. A later return must beat it.
  // The margin keeps a drop above a fresh return in place when the two servers' clocks differ.
  const top = activeOrderKeyAt(orderedAt + ORDER_CLOCK_SKEW_MS);
  return key < top ? top : key;
}

interface OriginReturns {
  get(key: string): number | undefined;
  set(key: string, returnedAt: number, first: string | undefined, second: string | undefined): void;
}

/** Active order with the Working section on: a thread goes to the top when it returns. */
export function inboxActiveOrder<T extends InboxOrderRow>(
  observedReturnAt?: (thread: T) => number | undefined,
  originReturns?: OriginReturns,
): ActiveOrder<T> {
  return {
    key: (thread) => inboxThreadSortKey(thread, observedReturnAt?.(thread)),
    arrangedKey: arrangedInboxKey,
    originAt: (thread, formation) => inboxOriginAt(thread, formation, originReturns),
  };
}

// Snapshots supply the return hidden by a later run or rollback. Single-thread updates can reuse
// what the client saw for this formation. Older servers fall back to formation time.
function inboxOriginAt(
  thread: InboxOrderRow,
  { formedAt, second, settledGroupMembers }: GroupFormation,
  originReturns?: OriginReturns,
): number {
  const requestedAt = toSortableTimestamp(thread.latestRun?.requestedAt ?? undefined) ?? 0;
  const completedAt = toSortableTimestamp(thread.latestRun?.completedAt ?? undefined) ?? 0;
  const key =
    originReturns && second
      ? JSON.stringify([
          thread.group?.id,
          thread.environmentId,
          thread.id,
          thread.createdAt,
          second.environmentId,
          second.id,
          formedAt,
        ])
      : undefined;
  const previous = key && originReturns ? originReturns.get(key) : undefined;
  const remember = (returnedAt: number) => {
    if (key && originReturns && second && previous !== returnedAt) {
      originReturns.set(key, returnedAt, thread.environmentId, second.environmentId);
    }
    return returnedAt;
  };
  // A paged shell has current placement fields but may lack the snapshot's historical return.
  const origin =
    thread.groupOrigin ??
    settledGroupMembers?.find(
      (row) =>
        row.groupId === thread.group?.id &&
        row.environmentId === thread.environmentId &&
        row.id === thread.id,
    )?.groupOrigin;
  if (
    origin?.formedAt === formedAt &&
    (origin.secondThreadId === undefined ||
      (origin.secondThreadId === second?.id && thread.environmentId === second.environmentId))
  ) {
    return remember(origin.returnedAt);
  }
  // A linked member can move formation earlier. Prefer what we saw at that
  // cutoff, then a local return that had already occurred by then.
  if (origin && origin.returnedAt <= formedAt && formedAt < origin.formedAt) {
    return remember(previous ?? origin.returnedAt);
  }
  if ("omitted" in thread && !thread.latestRun) return previous ?? 0;
  if (requestedAt > formedAt) return previous === undefined ? formedAt : remember(previous);
  // Stop can overwrite a completion observed before formation. Project filters
  // and linked machines can both produce a pair missing from the host snapshot.
  if (completedAt > formedAt && previous !== undefined && previous > requestedAt) return previous;
  return remember(groupReturnAt(formedAt, requestedAt, completedAt));
}

// A run in progress at formation held its request position until it completed.
export function groupReturnAt(formedAt: number, requestedAt: number, completedAt: number) {
  return completedAt > formedAt ? requestedAt : Math.max(requestedAt, completedAt);
}
