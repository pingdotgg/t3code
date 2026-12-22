import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { mSource, msg, type M } from "gt-i18n";

import type { EnvironmentThreadShell } from "./models.ts";
import { effectiveSnoozed } from "./threadSettled.ts";
import { isQuietlyWorkingThread } from "./threadStatus.ts";
import {
  activeOrderKeyAt,
  activeSortKeys,
  generateSpreadPinOrderKeys,
  pinOrderKeyBetween,
  planPinnedReorder,
} from "./threadSort.ts";

export type ThreadMoveDestination =
  | "up"
  | "down"
  | {
      readonly targetId: string | null;
      readonly section?: "pinned" | "active" | "settled";
      readonly placement: "before" | "after";
    };

export function threadOrderAfterMove(
  orderedIds: readonly string[],
  movedId: string,
  destination: ThreadMoveDestination,
): string[] | null {
  if (typeof destination === "object" && destination.section === "settled") return null;
  const from = orderedIds.indexOf(movedId);
  if (from < 0 && (typeof destination === "string" || destination.section === undefined))
    return null;
  const result = orderedIds.filter((id) => id !== movedId);
  let to: number;
  if (typeof destination === "string") {
    to = from + (destination === "up" ? -1 : 1);
    if (to < 0 || to >= orderedIds.length) return null;
  } else {
    if (destination.targetId === null) {
      if (destination.section === undefined) return null;
      to = destination.placement === "before" ? 0 : result.length;
    } else {
      const target = result.indexOf(destination.targetId);
      if (target < 0) return null;
      to = target + (destination.placement === "after" ? 1 : 0);
    }
  }
  if (to === from) return null;
  result.splice(to, 0, movedId);
  return result;
}

export type OrderRow = Pick<
  EnvironmentThreadShell,
  | "id"
  | "environmentId"
  | "pinOrderKey"
  | "activeOrderKey"
  | "createdAt"
  | "unsettledAt"
  | "pinnedAt"
> &
  // A group member's move is dated, so it does not drag members created before it.
  Partial<Pick<EnvironmentThreadShell, "activeOrderAt">> &
  Partial<Pick<EnvironmentThreadShell, "group">> &
  // Status inputs, so a step can tell a group's Working segment from the rows above its heading.
  Pick<
    EnvironmentThreadShell,
    | "runtime"
    | "blockedOnThreadWait"
    | "connectionPhase"
    | "remoteWorking"
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
    | "pendingGuestMessageCount"
    | "latestRun"
  > &
  Partial<Pick<EnvironmentThreadShell, "pendingBackgroundTasks" | "source">>;

/** Whether a row sits below its group's Working heading. */
function isQuietlyWorkingRow(row: OrderRow): boolean {
  return isQuietlyWorkingThread({
    ...row,
    blockedOnThreadWait: row.blockedOnThreadWait ?? false,
    remoteWorking: row.remoteWorking ?? false,
    pendingSubagentRequest: row.pendingSubagentRequest ?? null,
    pendingGuestMessageCount: row.pendingGuestMessageCount ?? 0,
  });
}

/**
 * The list keeps a group's members together at its first member's place, so
 * Move up and Move down step over a whole group instead of one of its rows.
 */
function resolveStep(
  ordered: readonly OrderRow[],
  movedId: string,
  direction: ThreadMoveDestination,
  index = ordered.findIndex((row) => rowId(row) === movedId),
  /**
   * Whether the caller's list draws a Working heading. A flat list (the arrangement sheet) shows
   * the group's stored order, so it steps plain; a list with the heading shows the partition.
   */
  respectWorkingBoundaries = false,
): { readonly movedId: string; readonly destination: ThreadMoveDestination } | null {
  if (typeof direction !== "string") return { movedId, destination: direction };
  if (index < 0) return null;
  const groupAt = (at: number) => ordered[at]?.group?.id;
  const lead = (at: number) => {
    let start = at;
    while (groupAt(start) !== undefined && groupAt(start - 1) === groupAt(start)) start -= 1;
    return start;
  };
  const group = groupAt(index);
  // Inside a group the list draws non-working members first, then working ones, each in stored
  // relative order. Resolve steps from that displayed order: a same-segment neighbor gives a
  // normal step, the other segment is a segment edge (no visible change), and no displayed
  // neighbor is the group's outer edge, which moves the whole group.
  if (group !== undefined && respectWorkingBoundaries) {
    const blockStart = lead(index);
    let blockEnd = index;
    while (groupAt(blockEnd + 1) === group) blockEnd += 1;
    const members: number[] = [];
    for (let i = blockStart; i <= blockEnd; i += 1)
      if (!isQuietlyWorkingRow(ordered[i]!)) members.push(i);
    for (let i = blockStart; i <= blockEnd; i += 1)
      if (isQuietlyWorkingRow(ordered[i]!)) members.push(i);
    const pos = members.indexOf(index);
    const neighbor = (step: 1 | -1) => members[pos + step];
    const drawn = neighbor(direction === "up" ? -1 : 1);
    if (
      drawn !== undefined &&
      isQuietlyWorkingRow(ordered[drawn]!) !== isQuietlyWorkingRow(ordered[index]!)
    )
      // The Working heading separates the two segments: a stored swap there changes nothing.
      return null;
    if (drawn !== undefined) {
      if (direction === "up")
        return drawn === index - 1
          ? { movedId, destination: "up" }
          : { movedId, destination: { targetId: rowId(ordered[drawn]!), placement: "before" } };
      return drawn === index + 1
        ? blockStart === index
          ? { movedId: rowId(ordered[index + 1]!), destination: "up" }
          : { movedId, destination: "down" }
        : blockStart === index
          ? {
              movedId: rowId(ordered[drawn]!),
              destination: { targetId: movedId, placement: "before" },
            }
          : { movedId, destination: { targetId: rowId(ordered[drawn]!), placement: "after" } };
    }
    // Outer group edge: the group keeps its stored leader as the placement anchor.
    const leader = rowId(ordered[blockStart]!);
    if (direction === "up") {
      const above = lead(blockStart - 1);
      if (blockStart === 0) return null;
      const targetId = rowId(ordered[above]!);
      return above === blockStart - 1
        ? { movedId: leader, destination: "up" }
        : { movedId: leader, destination: { targetId, placement: "before" } };
    }
    const next = ordered[blockEnd + 1];
    if (next === undefined) return null;
    return {
      movedId: rowId(next),
      destination: { targetId: leader, placement: "before" },
    };
  }
  if (direction === "up") {
    if (index === 0) return null;
    const above = group !== undefined && groupAt(index - 1) === group ? index - 1 : lead(index - 1);
    const targetId = rowId(ordered[above]!);
    return above === index - 1
      ? { movedId, destination: "up" }
      : { movedId, destination: { targetId, placement: "before" } };
  }
  const next = ordered[index + 1];
  if (next === undefined) return null;
  if (group !== undefined) {
    // The group stays at its first member's place: a row moving into the lead takes it.
    if (groupAt(index + 1) === group)
      return lead(index) === index
        ? { movedId: rowId(next), destination: "up" }
        : { movedId, destination: "down" };
    return {
      movedId: rowId(next),
      destination: { targetId: rowId(ordered[lead(index)]!), placement: "before" },
    };
  }
  let last = index + 1;
  while (groupAt(last) !== undefined && groupAt(last + 1) === groupAt(last)) last += 1;
  return last === index + 1
    ? { movedId, destination: "down" }
    : { movedId, destination: { targetId: rowId(ordered[last]!), placement: "after" } };
}

export interface PendingThreadOrder {
  readonly section: "pinned" | "active";
  readonly orderedIds: readonly string[];
  readonly before: ReadonlyMap<string, ReturnType<typeof savedOrder>>;
  readonly assignments: ReadonlyMap<string, string>;
  readonly confirmed: ReadonlySet<string>;
  readonly commandsComplete: boolean;
}

function rowId(row: OrderRow): string {
  return `${row.environmentId}:${row.id}`;
}

function storedKey(row: OrderRow, section: PendingThreadOrder["section"]) {
  return (section === "pinned" ? row.pinOrderKey : row.activeOrderKey) ?? null;
}

/** What a row saves: our own writes change only `key`, so any other difference is external. */
function savedOrder(row: OrderRow, section: PendingThreadOrder["section"]) {
  return {
    key: storedKey(row, section),
    anchor: section === "pinned" ? (row.pinnedAt ?? "") : (row.unsettledAt ?? row.createdAt),
    group: row.group?.id ?? null,
  };
}

/** Each row's sort key. Active keys depend on the row's group, hence the whole list. */
function sortKeys(
  rows: readonly OrderRow[],
  section: PendingThreadOrder["section"],
  context: readonly OrderRow[] = rows,
): ReadonlyMap<OrderRow, string | null> {
  return section === "active"
    ? activeSortKeys(rows, undefined, context)
    : new Map(rows.map((row) => [row, storedKey(row, section)]));
}

export function createThreadMovePlanner(input: {
  readonly ordered: readonly OrderRow[];
  readonly allThreads?: readonly OrderRow[];
  readonly section: PendingThreadOrder["section"];
  readonly reorderableEnvironmentIds: ReadonlySet<EnvironmentId>;
  /** Set when the caller's list draws a Working heading (see `resolveStep`). */
  readonly respectWorkingBoundaries?: boolean;
}) {
  const orderedIds = input.ordered.map(rowId);
  // Hidden rows keep their stored key: only stored keys can collide with a write.
  const keysById = new Map([
    ...(input.allThreads ?? input.ordered).map(
      (row) => [rowId(row), storedKey(row, input.section)] as const,
    ),
    ...[...sortKeys(input.ordered, input.section, input.allThreads)].map(
      ([row, key]) => [rowId(row), key] as const,
    ),
  ]);
  const writableIds = new Set(
    (input.allThreads ?? input.ordered)
      .filter((row) => input.reorderableEnvironmentIds.has(row.environmentId))
      .map(rowId),
  );
  return (movedId: string, direction: ThreadMoveDestination) => {
    if (!writableIds.has(movedId)) return null;
    const step = resolveStep(
      input.ordered,
      movedId,
      direction,
      undefined,
      input.respectWorkingBoundaries === true,
    );
    if (step === null) return null;
    const nextIds = threadOrderAfterMove(orderedIds, step.movedId, step.destination);
    if (nextIds === null) return null;
    const assignments = planPinnedReorder({
      orderedIds: nextIds,
      keysById,
      movedId: step.movedId,
      // oxlint-disable-next-line effecttsgo/global-date -- Use the wall clock at drop time, as the web sidebar does.
      topKey: input.section === "active" ? activeOrderKeyAt(Date.now()) : null,
    });
    return assignments === null ||
      assignments.length === 0 ||
      assignments.some((assignment) => !writableIds.has(assignment.id))
      ? null
      : assignments;
  };
}

export interface ThreadMoveAvailability {
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
}

/** Compute per section; per-card planner probes make minute ticks quadratic. */
export function computeThreadMoveAvailability(input: {
  readonly ordered: readonly OrderRow[];
  readonly allThreads?: readonly OrderRow[];
  readonly section: PendingThreadOrder["section"];
  readonly reorderableEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly pendingOrder?: PendingThreadOrder | null;
  /** Set when the caller's list draws a Working heading (see `resolveStep`). */
  readonly respectWorkingBoundaries?: boolean;
}): Map<string, ThreadMoveAvailability> {
  const result = new Map<string, ThreadMoveAvailability>();
  if (input.pendingOrder != null) return result;
  const rows = input.ordered;
  if (rows.length < 2) {
    for (const row of rows) result.set(rowId(row), { canMoveUp: false, canMoveDown: false });
    return result;
  }
  const orderedIds: string[] = [];
  const indexById = new Map<string, number>();
  for (const row of rows) {
    const id = rowId(row);
    indexById.set(id, orderedIds.length);
    orderedIds.push(id);
  }
  const keysById = new Map<string, string | null>();
  const writableIds = new Set<string>();
  for (const row of input.allThreads ?? input.ordered) {
    const id = rowId(row);
    keysById.set(id, storedKey(row, input.section));
    if (input.reorderableEnvironmentIds.has(row.environmentId)) writableIds.add(id);
  }
  for (const [row, key] of sortKeys(rows, input.section, input.allThreads)) {
    keysById.set(rowId(row), key);
  }
  const reservedKeys = new Set<string>();
  keysById.forEach((key, id) => {
    if (key != null && !indexById.has(id)) reservedKeys.add(key);
  });
  const midpoints = new Map<string, string | null>();
  const fastPathKey = (beforeKey: string | null, afterKey: string | null): string | null => {
    const memoKey = `${beforeKey ?? ""}\u0000${afterKey ?? ""}`;
    const cached = midpoints.get(memoKey);
    if (cached !== undefined) return cached;
    let key = pinOrderKeyBetween(beforeKey, afterKey);
    while (key !== null && reservedKeys.has(key)) key = pinOrderKeyBetween(key, afterKey);
    midpoints.set(memoKey, key);
    return key;
  };
  const spreadKeys = generateSpreadPinOrderKeys(orderedIds.length + reservedKeys.size)
    .filter((key) => !reservedKeys.has(key))
    .slice(0, orderedIds.length);
  const currentKeys = orderedIds.map((id) => keysById.get(id) ?? null);
  const writableRow = orderedIds.map((id) => writableIds.has(id));
  let baselineWrites = 0;
  let baselineUnwritableWrites = 0;
  for (let position = 0; position < orderedIds.length; position += 1) {
    if (currentKeys[position] === spreadKeys[position]) continue;
    baselineWrites += 1;
    if (!writableRow[position]) baselineUnwritableWrites += 1;
  }
  const rewriteViable = (from: number, to: number): boolean => {
    let writes = baselineWrites;
    let unwritableWrites = baselineUnwritableWrites;
    for (let position = Math.min(from, to); position <= Math.max(from, to); position += 1) {
      const source = position === to ? from : position + (from < to ? 1 : -1);
      if (currentKeys[position] !== spreadKeys[position]) {
        writes -= 1;
        if (!writableRow[position]) unwritableWrites -= 1;
      }
      if (currentKeys[source] !== spreadKeys[position]) {
        writes += 1;
        if (!writableRow[source]) unwritableWrites += 1;
      }
    }
    return writes > 0 && unwritableWrites === 0;
  };
  for (const row of rows) {
    const movedId = rowId(row);
    const denied = { canMoveUp: false, canMoveDown: false };
    if (!writableIds.has(movedId)) {
      result.set(movedId, denied);
      continue;
    }
    const index = indexById.get(movedId);
    if (index === undefined) {
      result.set(movedId, denied);
      continue;
    }
    const available = (direction: "up" | "down"): boolean => {
      const step = resolveStep(
        rows,
        movedId,
        direction,
        index,
        input.respectWorkingBoundaries === true,
      );
      if (!step) return false;
      const from = indexById.get(step.movedId)!;
      const to =
        typeof step.destination === "string"
          ? from + (step.destination === "up" ? -1 : 1)
          : indexById.get(step.destination.targetId!)!;
      const before = to < from ? to - 1 : to;
      const after = to < from ? to : to + 1;
      const beforeKey = currentKeys[before] ?? null;
      const afterKey = currentKeys[after] ?? null;
      if (
        (before < 0 || beforeKey !== null) &&
        (after >= rows.length || afterKey !== null) &&
        fastPathKey(beforeKey, afterKey) !== null
      ) {
        return writableRow[from]!;
      }
      return rewriteViable(from, to);
    };
    result.set(movedId, {
      canMoveUp: available("up"),
      canMoveDown: available("down"),
    });
  }
  return result;
}

export function createPendingThreadOrder(input: {
  readonly section: PendingThreadOrder["section"];
  readonly ordered: readonly OrderRow[];
  readonly movedId: string;
  readonly direction: ThreadMoveDestination;
  readonly assignments: readonly { readonly id: string; readonly orderKey: string }[];
  /** Set when the caller's list draws a Working heading (see `resolveStep`). */
  readonly respectWorkingBoundaries?: boolean;
}): PendingThreadOrder {
  const step = resolveStep(
    input.ordered,
    input.movedId,
    input.direction,
    undefined,
    input.respectWorkingBoundaries === true,
  );
  const orderedIds =
    step && threadOrderAfterMove(input.ordered.map(rowId), step.movedId, step.destination);
  if (!orderedIds) throw new Error("Cannot begin an invalid thread move");
  return {
    section: input.section,
    orderedIds,
    // Grouped rows' sort keys move when another member saves, so the hold tracks saved keys.
    before: new Map(input.ordered.map((row) => [rowId(row), savedOrder(row, input.section)])),
    assignments: new Map(input.assignments.map(({ id, orderKey }) => [id, orderKey])),
    confirmed: new Set(),
    commandsComplete: false,
  };
}

/** Receipts and shell updates arrive independently. Only our own key writes
 * may pass through the hold; membership and other arrangement changes win. */
export function reconcilePendingThreadOrder(
  pending: PendingThreadOrder,
  ordered: readonly OrderRow[],
): PendingThreadOrder | null {
  if (ordered.length !== pending.before.size) return null;
  const confirmed = new Set(pending.confirmed);
  for (const row of ordered) {
    const id = rowId(row);
    const before = pending.before.get(id);
    const current = savedOrder(row, pending.section);
    if (before === undefined || current.anchor !== before.anchor || current.group !== before.group)
      return null;
    const assigned = pending.assignments.get(id);
    if (assigned !== undefined && current.key === assigned) confirmed.add(id);
    else if (current.key !== before.key || confirmed.has(id)) return null;
  }
  if (pending.commandsComplete && confirmed.size === pending.assignments.size) return null;
  return confirmed.size === pending.confirmed.size ? pending : { ...pending, confirmed };
}

export function applyPendingThreadOrder<T extends OrderRow>(
  rows: readonly T[],
  section: PendingThreadOrder["section"],
  pending: PendingThreadOrder | null | undefined,
): T[] {
  if (pending == null || pending.section !== section) return [...rows];
  const rank = new Map(pending.orderedIds.map((id, index) => [id, index]));
  return [...rows].sort(
    (left, right) => (rank.get(rowId(left)) ?? Infinity) - (rank.get(rowId(right)) ?? Infinity),
  );
}

export function threadDropLifecycle(
  thread: EnvironmentThreadShell,
  section: "pinned" | "active",
  now: string,
) {
  if (section === "pinned") return { pin: true, unpin: false, unsettle: false, unsnooze: false };
  return {
    pin: false,
    unpin: thread.pinnedAt != null,
    unsettle: thread.settledOverride === "settled",
    unsnooze: effectiveSnoozed(thread, { now }),
  };
}

export type ThreadDragSection = "pinned" | "active" | "snoozed" | "settled";

export function threadDragAction(
  source: ThreadDragSection,
  destination: ThreadDragSection,
  resolve: M = mSource,
) {
  if (destination === "snoozed") return null;
  if (destination === "settled")
    return source === "settled" ? null : resolve(msg({ context: "verb, thread action" })`Settle`);
  if (source === destination) return resolve(msg({ context: "verb, thread action" })`Reorder`);
  if (destination === "pinned") return resolve(msg({ context: "verb, thread action" })`Pin`);
  if (source === "pinned") return resolve(msg({ context: "verb, thread action" })`Unpin`);
  if (source === "settled") return resolve(msg({ context: "verb, thread action" })`Unsettle`);
  return resolve(msg({ context: "verb, thread action" })`Unsnooze`);
}
