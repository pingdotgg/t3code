import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { mSource, msg, type M } from "gt-i18n";

import type { EnvironmentThreadShell } from "./models.ts";
import { adjacentGroupMembers, captainsFirst, placePinnedGroups } from "./threadGroups.ts";
import { sortInboxThreadsByReturn, sortWorkingThreadsBySend } from "./threadInbox.ts";
import { effectiveSnoozed } from "./threadSettled.ts";
import {
  activeOrderKeyAt,
  activeSortKeys,
  generateSpreadPinOrderKeys,
  pinOrderKeyBetween,
  planPinnedReorder,
  sortActiveThreadsByOrderKey,
  sortPinnedThreadsByOrderKey,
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
  Partial<Pick<EnvironmentThreadShell, "group" | "captain">>;

/**
 * The list keeps a group's members together at its first member's place, so
 * Move up and Move down step over a whole group instead of one of its rows.
 */
function resolveStep(
  ordered: readonly OrderRow[],
  movedId: string,
  direction: ThreadMoveDestination,
  index = ordered.findIndex((row) => rowId(row) === movedId),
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

/** Captains keep Active order keys, but a move can only displace a row on the same shelf. */
export function activeThreadMoveOrder(
  ordered: readonly EnvironmentThreadShell[],
  separate: boolean,
) {
  if (!separate) return { ordered, captainCount: 0 };
  const { captainThreads, activeThreads } = captainsFirst(ordered, true, true);
  return {
    ordered: captainThreads.length > 0 ? [...captainThreads, ...activeThreads] : activeThreads,
    captainCount: captainThreads.length,
  };
}

interface ThreadMoveInput {
  readonly ordered: readonly OrderRow[];
  readonly captainCount?: number;
  readonly allThreads?: readonly OrderRow[];
  readonly section: PendingThreadOrder["section"];
  readonly reorderableEnvironmentIds: ReadonlySet<EnvironmentId>;
}

export function createThreadMovePlanner(input: ThreadMoveInput) {
  if (input.section !== "active" || !input.captainCount) return createShelfMovePlanner(input);
  const captains = input.ordered.slice(0, input.captainCount);
  const active = input.ordered.slice(input.captainCount);
  // A returning captain joins its group in Active if an ordinary member is already there.
  const candidates = input.allThreads?.filter((row) => row.captain) ?? captains;
  const members = active.filter((row) => row.group && !row.captain);
  const { captainThreads } = captainsFirst([...candidates, ...members], true, true);
  const captainIds = new Set(captainThreads.map(rowId));
  const planCaptains = createShelfMovePlanner({ ...input, ordered: captains });
  const planActive = createShelfMovePlanner({ ...input, ordered: active });
  return (movedId: string, direction: ThreadMoveDestination) => {
    if (!captainIds.has(movedId)) return planActive(movedId, direction);
    // The Captains header targets its first row. A drop with no target row is on empty Active.
    if (
      typeof direction === "object" &&
      direction.targetId === null &&
      active.length === 0 &&
      captains.some((row) => rowId(row) === movedId)
    )
      return null;
    return planCaptains(movedId, direction);
  };
}

function createShelfMovePlanner(input: ThreadMoveInput) {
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
    const step = resolveStep(input.ordered, movedId, direction);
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
export function computeThreadMoveAvailability(
  input: ThreadMoveInput & {
    readonly pendingOrder?: PendingThreadOrder | null;
  },
): Map<string, ThreadMoveAvailability> {
  const result = new Map<string, ThreadMoveAvailability>();
  if (input.pendingOrder != null) return result;
  if (input.section === "active" && input.captainCount) {
    const shared = { ...input, captainCount: 0 };
    return new Map([
      ...computeThreadMoveAvailability({
        ...shared,
        ordered: input.ordered.slice(0, input.captainCount),
      }),
      ...computeThreadMoveAvailability({
        ...shared,
        ordered: input.ordered.slice(input.captainCount),
      }),
    ]);
  }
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
      const step = resolveStep(rows, movedId, direction, index);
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

// Adjacent pins on screen can have another group's stored key between them.
function orderPinsAfterMove<T extends OrderRow>(
  pins: readonly T[],
  keys: ReadonlyMap<string, string>,
) {
  return sortPinnedThreadsByOrderKey(
    pins.map((thread) => {
      const pinOrderKey = keys.get(rowId(thread));
      return pinOrderKey === undefined ? thread : { ...thread, pinOrderKey };
    }),
  );
}

export interface ThreadArrangementRow {
  readonly key: string;
  readonly section: ThreadDragSection;
  readonly thread?: EnvironmentThreadShell;
  readonly more?: true;
  readonly offset: number;
  readonly height: number;
  readonly headerCount?: number;
  readonly firstId?: string;
}

export function threadArrangementRows(input: {
  readonly sections: {
    readonly pinned: readonly EnvironmentThreadShell[];
    readonly active: readonly EnvironmentThreadShell[];
    readonly captainCount: number;
    readonly snoozed: readonly EnvironmentThreadShell[];
  };
  readonly expanded: { readonly snoozed: boolean; readonly settled: boolean };
  readonly visibleSettled: readonly EnvironmentThreadShell[];
  readonly settledCount: number;
  readonly rowHeight: number;
  readonly headerHeight: number;
}) {
  const { sections, expanded, visibleSettled, settledCount, headerHeight, rowHeight } = input;
  const rows: ThreadArrangementRow[] = [];
  let offset = 0;
  const add = (key: ThreadDragSection | "captains", threads: readonly EnvironmentThreadShell[]) => {
    const section = key === "captains" ? "active" : key;
    rows.push({
      key,
      section,
      offset,
      height: headerHeight,
      headerCount: section === "settled" ? settledCount : threads.length,
      // Both headers target Active. Name the first row to keep drops in the right partition.
      ...(section === "active" && sections.captainCount && threads[0]
        ? { firstId: rowId(threads[0]) }
        : {}),
    });
    offset += headerHeight;
    if ((section === "snoozed" || section === "settled") && !expanded[section]) return;
    for (const thread of threads) {
      rows.push({ key: rowId(thread), section, thread, offset, height: rowHeight });
      offset += rowHeight;
    }
  };
  add("pinned", sections.pinned);
  if (sections.captainCount > 0) add("captains", sections.active.slice(0, sections.captainCount));
  add(
    "active",
    sections.captainCount > 0 ? sections.active.slice(sections.captainCount) : sections.active,
  );
  if (sections.snoozed.length > 0) add("snoozed", sections.snoozed);
  add("settled", visibleSettled);
  if (expanded.settled && settledCount > visibleSettled.length) {
    rows.push({ key: "settled-more", section: "settled", more: true, offset, height: rowHeight });
  }
  return rows;
}

export function threadArrangementPreviewTops(input: {
  readonly sections: {
    readonly arrangeablePinned: readonly EnvironmentThreadShell[];
    readonly followers: readonly EnvironmentThreadShell[];
    readonly active: readonly EnvironmentThreadShell[];
  };
  readonly threads: readonly EnvironmentThreadShell[];
  readonly source: EnvironmentThreadShell;
  readonly section: "pinned" | "active" | "settled";
  readonly keys: ReadonlyMap<string, string>;
  readonly now: string;
  readonly boringSidebarEnabled: boolean;
  readonly captainsShelfEnabled?: boolean;
  readonly workingShelfEnabled: boolean;
  readonly returnedAt: (thread: EnvironmentThreadShell) => number | undefined;
  readonly headerHeight: number;
  readonly rowHeight: number;
}) {
  const { sections, source, section, keys, headerHeight, rowHeight } = input;
  const groupId = source.group?.id;
  if (
    section !== "pinned" &&
    !sections.arrangeablePinned.some(
      (pin) =>
        pin === source ||
        (section === "active" && groupId !== undefined && pin.group?.id === groupId),
    )
  )
    return undefined;

  const pins = sections.arrangeablePinned.filter((thread) => thread !== source);
  const reorderingPins = section === "pinned" && pins.length !== sections.arrangeablePinned.length;
  const active = reorderingPins ? [] : sections.active.filter((thread) => thread !== source);
  active.push(...sections.followers);
  if (section === "pinned") pins.push({ ...source, pinnedAt: source.pinnedAt ?? input.now });
  else if (section === "active") active.push({ ...source, pinnedAt: null, pinOrderKey: null });

  const ordered =
    section === "pinned" ? orderPinsAfterMove(pins, keys) : sortPinnedThreadsByOrderKey(pins);
  const placed = [...ordered];
  placePinnedGroups(placed, active);
  const followers = sortPinnedThreadsByOrderKey(placed).filter((thread) => thread.pinnedAt == null);
  const pinned = adjacentGroupMembers([...ordered, ...followers]);
  const tops = new Map<string, number | null>(
    pinned.map((thread, i) => [rowId(thread), headerHeight + i * rowHeight]),
  );
  if (reorderingPins) return tops;

  const activeTop = headerHeight + pinned.length * rowHeight;
  let sorted: readonly EnvironmentThreadShell[] = active;
  if (section !== "pinned") {
    const remaining = active.map((thread) => {
      const activeOrderKey = keys.get(rowId(thread));
      return activeOrderKey === undefined
        ? thread
        : { ...thread, activeOrderKey, activeOrderAt: input.now };
    });
    // A settled origin still anchors its group, but settling clears its saved move and reopen time.
    const context =
      section === "settled" && source.activeOrderKey != null
        ? input.threads.map((thread) =>
            thread === source
              ? { ...thread, activeOrderKey: null, activeOrderAt: null, unsettledAt: null }
              : thread,
          )
        : input.threads;
    sorted = input.boringSidebarEnabled
      ? sortWorkingThreadsBySend(remaining)
      : input.workingShelfEnabled
        ? sortInboxThreadsByReturn(remaining, input.returnedAt, context)
        : adjacentGroupMembers(sortActiveThreadsByOrderKey(remaining, undefined, context), true);
  }
  const { ordered: displayed, captainCount } = activeThreadMoveOrder(
    sorted,
    input.captainsShelfEnabled === true && !input.boringSidebarEnabled,
  );
  const extraHeader = captainCount > 0 ? headerHeight : 0;
  // A missing entry uses the drag gap. Hide a disappearing header instead of shifting it onto Active.
  tops.set("captains", captainCount > 0 ? activeTop : null);
  tops.set("active", activeTop + extraHeader + captainCount * rowHeight);
  displayed.forEach((thread, i) =>
    tops.set(
      rowId(thread),
      activeTop + headerHeight + i * rowHeight + (i < captainCount ? 0 : extraHeader),
    ),
  );
  return tops;
}

export function createPendingThreadOrder(input: {
  readonly section: PendingThreadOrder["section"];
  readonly ordered: readonly OrderRow[];
  readonly movedId: string;
  readonly direction: ThreadMoveDestination;
  readonly assignments: readonly { readonly id: string; readonly orderKey: string }[];
}): PendingThreadOrder {
  const step = resolveStep(input.ordered, input.movedId, input.direction);
  const orderedIds =
    step && threadOrderAfterMove(input.ordered.map(rowId), step.movedId, step.destination);
  if (!orderedIds) throw new Error("Cannot begin an invalid thread move");
  const assignments = new Map(input.assignments.map(({ id, orderKey }) => [id, orderKey]));
  return {
    section: input.section,
    orderedIds:
      input.section === "pinned"
        ? orderPinsAfterMove(input.ordered, assignments).map(rowId)
        : orderedIds,
    // Grouped rows' sort keys move when another member saves, so the hold tracks saved keys.
    before: new Map(input.ordered.map((row) => [rowId(row), savedOrder(row, input.section)])),
    assignments,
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

/** A group move can assign a key to a sibling instead of the dragged thread. */
export function threadReorderLifecycle(
  thread: EnvironmentThreadShell,
  section: "pinned" | "active",
  now: string,
  ordered: readonly EnvironmentThreadShell[],
  targets: readonly EnvironmentThreadShell[],
) {
  const lifecycle = threadDropLifecycle(thread, section, now);
  const listed = ordered.some(
    (row) => row.id === thread.id && row.environmentId === thread.environmentId,
  );
  const reopen: { target: EnvironmentThreadShell; restoreUnsettledAt?: string | null }[] = [];
  // Queued replies already list settled rows in Active. Preserve the timestamps we planned
  // against, or reopening a group leader can move it back ahead of the sibling we just placed.
  if (lifecycle.unsettle) {
    reopen.push(
      listed
        ? { target: thread, restoreUnsettledAt: thread.unsettledAt ?? null }
        : { target: thread },
    );
  }
  if (section === "active") {
    for (const target of targets) {
      if (target.settledOverride === "settled" && rowId(target) !== rowId(thread)) {
        reopen.push({ target, restoreUnsettledAt: target.unsettledAt ?? null });
      }
    }
  }
  const crossSection = lifecycle.unpin || reopen.length > 0 || lifecycle.unsnooze || !listed;
  return { lifecycle, crossSection, reopen };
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
