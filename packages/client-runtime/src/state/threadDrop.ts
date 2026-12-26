import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";

import type { EnvironmentThreadShell } from "./models.ts";
import { adjacentGroupMembers } from "./threadGroups.ts";
import type { ThreadListSection } from "./threadList.ts";
import {
  activeOrderKeyAt,
  activeSortKeys,
  pinOrderKeyBetween,
  planPinnedReorder,
} from "./threadSort.ts";

// The drop rules of every thread list that lists group headings: the web sidebar and the mobile
// Arrange threads sheet.
// Snoozed rows cannot accept drops without a wake time. Working rows only drag out as chat context.

export type ThreadDropSection = ThreadListSection;

const DROP_MARKER_PREFIX = "sidebar-marker-";

export type ThreadDropMarker =
  | "pinned-header"
  | "active-placeholder"
  | "settled-placeholder"
  | "pinned-divider"
  | "working-header"
  | "snoozed-header"
  | "settled-header";

export function threadDropMarkerId(marker: ThreadDropMarker): string {
  return `${DROP_MARKER_PREFIX}${marker}`;
}

export type ThreadDropItem =
  | {
      readonly kind: "thread";
      readonly key: string;
      readonly section: ThreadDropSection;
      /** The thread group this row lists under. */
      readonly group?: string;
      /** A member of a collapsed group. It keeps its place in the order and draws no row. */
      readonly hidden?: true;
      readonly captain?: true;
    }
  | {
      /** A thread group's heading. Its members follow it. */
      readonly kind: "group";
      readonly key: string;
      readonly section: ThreadDropSection;
      readonly group: string;
      readonly collapsed?: true;
    }
  | { readonly kind: "marker"; readonly marker: ThreadDropMarker };

export function threadDropItemId(item: ThreadDropItem): string {
  return item.kind === "marker" ? threadDropMarkerId(item.marker) : item.key;
}

function sectionAtDropSlot(items: readonly ThreadDropItem[], index: number): ThreadDropSection {
  let section: ThreadDropSection = "pinned";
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

export type ThreadDropTarget = {
  readonly section: "pinned" | "active" | "settled";
  readonly pinnedOrder: readonly string[];
  readonly activeOrder: readonly string[];
  /** The headings and threads of the target section, in the order the drop gives them. */
  readonly rows: readonly string[];
  /** The group the dropped thread ends in. */
  readonly group: string | null;
  /**
   * The threads whose order keys bound the dropped rows. Set when the target section lists a
   * group or a captain: a group takes the place of its first member, and captains list first
   * whatever their keys, so the rows next to the drop are not always the bounds.
   */
  readonly bounds?: { readonly before: string | null; readonly after: string | null };
  /** The member that becomes first in the dragged thread's group once the thread moves. */
  readonly heir?: string;
  /** The members that list above the dropped thread in the group it ends in, in order. */
  readonly above?: readonly string[];
  /** The row keeps its place and its group, so the drop changes nothing. */
  readonly stays?: true;
};

const inGroup = (item: ThreadDropItem | undefined, group: string) =>
  item?.kind === "thread" && item.group === group;
const hiddenIn = (item: ThreadDropItem | undefined, group: string) =>
  item?.kind === "thread" && item.group === group && item.hidden === true;

/**
 * Where a drag over `overId` puts the dragged row. A thread dropped under a group's heading or
 * between its members joins the group; dropped anywhere else in Pinned or Active, it leaves its
 * group. A heading moves with its members, within its section and never into another group.
 * In Active, groups list above ungrouped threads, so a drop across that line returns null.
 */
export function resolveThreadDropTarget(
  items: readonly ThreadDropItem[],
  activeKey: string,
  overId: string,
): ThreadDropTarget | null {
  const activeIndex = items.findIndex((item) => threadDropItemId(item) === activeKey);
  const overIndex = items.findIndex((item) => threadDropItemId(item) === overId);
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
  const section = sectionAtDropSlot(moved, at);
  if (section === "working" || section === "snoozed") return null;
  if (active.kind === "group" && (section !== active.section || section === "settled")) return null;
  const pinnedOrder: string[] = [];
  const activeOrder: string[] = [];
  const pinnedRows: string[] = [];
  const activeRows: string[] = [];
  const captainGroups = new Set<string>();
  let needsBounds = active.kind === "group" || active.group !== undefined;
  let currentSection: ThreadDropSection = "pinned";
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
    if (item.kind === "thread") {
      (currentSection === "pinned" ? pinnedOrder : activeOrder).push(item.key);
      if (item.captain && currentSection === "active") {
        if (section === "active") needsBounds = true;
        if (item.group !== undefined) captainGroups.add(item.group);
      }
    } else if (currentSection === section) needsBounds = true;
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
  const loose = (item: ThreadDropItem | undefined) =>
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
  const leads = (item: Exclude<ThreadDropItem, { kind: "marker" }>) =>
    item.group === undefined
      ? item.kind === "thread" && item.captain === true
      : captainGroups.has(item.group);
  const dropLeads =
    group === null ? active.kind === "thread" && active.captain === true : captainGroups.has(group);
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
    if (section === "active" && (loose(item) === (group !== null) || leads(item) !== dropLeads))
      return lead(index + step, step);
    if (loose(item)) return item.key;
    let first = index;
    while (inGroup(moved[first - 1], item.group!)) first -= 1;
    if (item.kind === "group") first += 1;
    const member = moved[first];
    // A heading that lost its only member to this drag has no unit.
    return inGroup(member, item.group!) ? threadDropItemId(member!) : lead(index + step, step);
  };
  const joins = active.kind === "thread" && group !== null;
  const next = items[activeIndex + 1];
  const heir =
    active.kind === "thread" &&
    active.group !== undefined &&
    items[activeIndex - 1]?.kind === "group" &&
    inGroup(next, active.group) &&
    !(group === active.group && before?.kind === "group")
      ? threadDropItemId(next!)
      : undefined;
  let top = at;
  if (joins) while (inGroup(moved[top - 1], group)) top -= 1;
  return {
    ...(heir === undefined ? {} : { heir }),
    ...(joins ? { above: moved.slice(top, at).map(threadDropItemId) } : {}),
    ...(at === activeIndex && group === own ? { stays: true as const } : {}),
    section,
    pinnedOrder,
    activeOrder,
    rows: section === "pinned" ? pinnedRows : section === "active" ? activeRows : [],
    group,
    ...(needsBounds && section !== "settled"
      ? {
          bounds: {
            before:
              joins && before?.kind === "thread" ? before.key : lead(at - (joins ? 2 : 1), -1),
            after: joins
              ? inGroup(after, group)
                ? threadDropItemId(after!)
                : null
              : lead(at + block.length, 1),
          },
        }
      : {}),
  };
}

export type ThreadDropPlan =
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

/**
 * `count` new order keys, in order, for rows dropped between the `bounds` threads. Null when a
 * bounding thread has no stored key or the keys leave no room.
 */
function orderKeysWithin(
  bounds: NonNullable<ThreadDropTarget["bounds"]>,
  keysById: ReadonlyMap<string, string | null | undefined>,
  count: number,
  section: ThreadDropTarget["section"],
): string[] | null {
  const keyOf = (id: string | null) => (id === null ? null : (keysById.get(id) ?? undefined));
  const before = keyOf(bounds.before);
  const after = keyOf(bounds.after);
  if (before === undefined || after === undefined) return null;
  const taken = new Set(keysById.values());
  // Leave space above the first Active row for future returns.
  // oxlint-disable-next-line effecttsgo/global-date -- Use the wall clock at drop time.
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
export function planThreadGroupMove(input: {
  readonly members: readonly string[];
  readonly target: Pick<ThreadDropTarget, "section" | "bounds">;
  readonly keysById: ReadonlyMap<string, string | null | undefined>;
  readonly reorderableKeys: ReadonlySet<string>;
}): ReadonlyArray<{ readonly id: string; readonly orderKey: string }> | null {
  const { members, target } = input;
  if (!target.bounds || members.some((key) => !input.reorderableKeys.has(key))) return null;
  const keys = orderKeysWithin(target.bounds, input.keysById, members.length, target.section);
  return keys && keys.map((orderKey, index) => ({ id: members[index]!, orderKey }));
}

export function planThreadDrop(input: {
  readonly activeKey: string;
  readonly activeSection: ThreadDropSection;
  readonly activePinned?: boolean;
  readonly activeSettled?: boolean;
  readonly supportsSettlement?: boolean;
  readonly target: Pick<
    ThreadDropTarget,
    "section" | "pinnedOrder" | "activeOrder" | "bounds" | "heir" | "above" | "stays"
  >;
  readonly pinnedOrder: readonly string[];
  readonly pinnedKeysById: ReadonlyMap<string, string | null | undefined>;
  readonly reorderableKeys: ReadonlySet<string>;
  readonly activeOrder: readonly string[];
  readonly activeKeysById: ReadonlyMap<string, string | null | undefined>;
}): ThreadDropPlan {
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
      // oxlint-disable-next-line effecttsgo/global-date -- Use the wall clock at drop time.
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

type DropThread = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "group" | "pinnedAt" | "settledOverride"
>;

const dropKeyOf = (thread: Pick<DropThread, "environmentId" | "id">) =>
  `${thread.environmentId}:${thread.id}`;

/**
 * What dropping the dragged row on `overId` does, with the keys it writes and the group it ends
 * in. Null when the drop changes nothing or cannot be saved.
 */
export function planThreadListDrop<T extends DropThread>(input: {
  readonly items: readonly ThreadDropItem[];
  readonly activeKey: string;
  readonly overId: string;
  readonly threadByKey: ReadonlyMap<string, T>;
  /** The section each listed thread's row is under. */
  readonly sectionByKey: ReadonlyMap<string, ThreadDropSection>;
  /** Each group heading by its item key, with the members listed under it. */
  readonly headings: ReadonlyMap<
    string,
    {
      readonly group: ThreadGroup;
      readonly section: ThreadDropSection;
      readonly members: readonly T[];
    }
  >;
  readonly pinnedOrder: readonly string[];
  readonly activeOrder: readonly string[];
  readonly pinnedKeysById: ReadonlyMap<string, string | null | undefined>;
  readonly activeKeysById: ReadonlyMap<string, string | null | undefined>;
  readonly reorderableKeys: ReadonlySet<string>;
  readonly supportsSettlement: (thread: T) => boolean;
  readonly groupsEnabled: (thread: T) => boolean;
}) {
  const { activeKey, pinnedKeysById, activeKeysById, reorderableKeys } = input;
  const target = resolveThreadDropTarget(input.items, activeKey, input.overId);
  if (target === null) return null;
  const heading = input.headings.get(activeKey);
  if (heading) {
    const pinned = target.section === "pinned";
    const order = pinned ? target.pinnedOrder : target.activeOrder;
    const current = pinned ? input.pinnedOrder : input.activeOrder;
    if (order.every((key, index) => key === current[index])) return null;
    // Unpinned members of a pinned group follow its pinned members and hold no place of their own.
    const members = heading.members.filter((member) => !pinned || member.pinnedAt != null);
    const assignments = planThreadGroupMove({
      members: members.map(dropKeyOf),
      target,
      keysById: pinned ? pinnedKeysById : activeKeysById,
      reorderableKeys,
    });
    const thread = members[0];
    if (!assignments || !thread) return null;
    return {
      target,
      thread,
      source: heading.section,
      group: undefined,
      plan: pinned
        ? ({ kind: "reorder-pinned", order, assignments } as const)
        : ({
            kind: "move-active",
            order,
            assignments,
            unpin: false,
            unsettle: false,
            unsnooze: false,
          } as const),
    };
  }
  const thread = input.threadByKey.get(activeKey);
  const listed = input.sectionByKey.get(activeKey);
  if (thread === undefined || listed === undefined) return null;
  // An unpinned member of a pinned group lists under Pinned. A drop there pins it.
  const source = listed === "pinned" && thread.pinnedAt == null ? "active" : listed;
  const plan = planThreadDrop({
    activeKey,
    activeSection: source,
    activePinned: thread.pinnedAt != null,
    activeSettled: thread.settledOverride === "settled",
    supportsSettlement: input.supportsSettlement(thread),
    target,
    pinnedOrder: input.pinnedOrder,
    pinnedKeysById,
    reorderableKeys,
    activeOrder: input.activeOrder,
    activeKeysById,
  });
  // A pin with no key goes to the top of Pinned, and the thread's group would go with it.
  if (
    (listed === "pinned" || target.group !== null) &&
    plan.kind === "pin" &&
    plan.orderKey === undefined
  )
    return null;
  const from = thread.group?.id ?? null;
  const to =
    target.group === null
      ? null
      : [...input.headings.values()].find((candidate) => candidate.group.id === target.group)
          ?.group;
  // A thread that comes back from Snoozed or Settled keeps its group wherever it lands.
  const group =
    to === undefined ||
    target.group === from ||
    (listed !== "pinned" && listed !== "active") ||
    !reorderableKeys.has(activeKey) ||
    !input.groupsEnabled(thread)
      ? undefined
      : { from, to };
  if (plan.kind === "none") {
    // No plan also means the order could not be written. Only a drop that keeps the order and
    // leaves the group's first place alone can change the group with no key write.
    const order = target.section === "pinned" ? target.pinnedOrder : target.activeOrder;
    const current = target.section === "pinned" ? input.pinnedOrder : input.activeOrder;
    if (
      group === undefined ||
      target.section !== source ||
      target.heir !== undefined ||
      order.length !== current.length ||
      order.some((key, index) => key !== current[index])
    )
      return null;
  }
  return { target, thread, source, group, plan };
}

export type PlannedThreadListDrop<T extends DropThread> = NonNullable<
  ReturnType<typeof planThreadListDrop<T>>
>;

type ArrangementSection = "pinned" | "active" | "snoozed" | "settled";

export type ThreadArrangementRow<T> =
  | {
      readonly kind: "header";
      readonly key: ArrangementSection;
      readonly section: ArrangementSection;
    }
  | {
      readonly kind: "group";
      readonly key: string;
      readonly section: "pinned" | "active";
      readonly group: ThreadGroup;
      readonly members: readonly T[];
    }
  | {
      readonly kind: "thread";
      readonly key: string;
      readonly section: ArrangementSection;
      readonly thread: T;
      /** Listed under a group heading. */
      readonly grouped: boolean;
    };

const SECTION_MARKERS = {
  pinned: "pinned-header",
  active: "pinned-divider",
  snoozed: "snoozed-header",
  settled: "settled-header",
} as const satisfies Record<ArrangementSection, ThreadDropMarker>;

function threadArrangementHeaderId(section: ArrangementSection) {
  return threadDropMarkerId(SECTION_MARKERS[section]);
}

/**
 * The Arrange threads sheet's rows and what `planThreadListDrop` needs to plan a drop in it.
 * Pinned and Active list each group under a heading, as the thread list does. Snoozed and Settled
 * stay flat: a drop there keeps the thread's group.
 */
export function threadArrangementDropModel<T extends EnvironmentThreadShell>(input: {
  readonly sections: {
    readonly pinned: readonly T[];
    readonly active: readonly T[];
    /** Null leaves the section out. */
    readonly snoozed: readonly T[] | null;
    readonly settled: readonly T[];
  };
  /** False when Active lists by send time with no groups, as the Boring sidebar does. */
  readonly activeGrouped: boolean;
  readonly allThreads: readonly T[];
}) {
  const rows: ThreadArrangementRow<T>[] = [];
  const items: ThreadDropItem[] = [];
  const headings = new Map<
    string,
    { readonly group: ThreadGroup; readonly section: ThreadDropSection; readonly members: T[] }
  >();
  const threadByKey = new Map<string, T>();
  const sectionByKey = new Map<string, ThreadDropSection>();
  for (const section of ["pinned", "active", "snoozed", "settled"] as const) {
    const listed = input.sections[section];
    if (listed === null) continue;
    // An Active that sorts itself still lists each group together, above ungrouped threads.
    const threads =
      section === "active" && input.activeGrouped ? adjacentGroupMembers(listed, true) : listed;
    rows.push({ kind: "header", key: section, section });
    items.push({ kind: "marker", marker: SECTION_MARKERS[section] });
    const grouped = section === "pinned" || (section === "active" && input.activeGrouped);
    let heading: string | null = null;
    for (const thread of threads) {
      const key = dropKeyOf(thread);
      const group = grouped ? thread.group : null;
      if (group) {
        const headingKey = `group:${section}:${group.id}`;
        const listed = headings.get(headingKey);
        if (listed) listed.members.push(thread);
        else if (section === "pinned" || section === "active") {
          headings.set(headingKey, { group, section, members: [thread] });
          rows.push({ kind: "group", key: headingKey, section, group, members: [] });
          items.push({ kind: "group", key: headingKey, section, group: group.id });
        }
        heading = headingKey;
      } else heading = null;
      threadByKey.set(key, thread);
      sectionByKey.set(key, section);
      rows.push({ kind: "thread", key, section, thread, grouped: heading !== null });
      items.push({
        kind: "thread",
        key,
        section,
        ...(group ? { group: group.id } : {}),
      });
    }
  }
  const pinnedKeysById = new Map<string, string | null>();
  const activeKeysById = new Map<string, string | null>();
  for (const thread of input.allThreads) {
    pinnedKeysById.set(dropKeyOf(thread), thread.pinOrderKey ?? null);
    activeKeysById.set(dropKeyOf(thread), thread.activeOrderKey ?? null);
  }
  for (const [thread, key] of activeSortKeys(input.sections.active, undefined, input.allThreads))
    activeKeysById.set(dropKeyOf(thread), key);
  return {
    rows: rows.map((row) =>
      row.kind === "group" ? { ...row, members: headings.get(row.key)!.members } : row,
    ),
    items,
    headings,
    threadByKey,
    sectionByKey,
    pinnedOrder: input.sections.pinned.map(dropKeyOf),
    activeOrder: (input.activeGrouped
      ? adjacentGroupMembers(input.sections.active, true)
      : input.sections.active
    ).map(dropKeyOf),
    pinnedKeysById,
    activeKeysById,
  };
}

export type ThreadArrangementDropModel<T extends EnvironmentThreadShell> = ReturnType<
  typeof threadArrangementDropModel<T>
>;

export type ThreadDropStep<T> =
  | { readonly kind: "settle"; readonly thread: T }
  | { readonly kind: "unpin"; readonly thread: T }
  | { readonly kind: "unsettle"; readonly thread: T }
  | { readonly kind: "unsnooze"; readonly thread: T }
  | { readonly kind: "pin"; readonly thread: T; readonly orderKey?: string }
  | {
      readonly kind: "reorder";
      readonly section: "pinned" | "active";
      readonly thread: T;
      readonly orderKey: string;
    }
  | { readonly kind: "group"; readonly thread: T; readonly group: ThreadGroup | null };

/**
 * The commands a planned drop sends, in order, as the web sidebar sends them. The group write goes
 * last, so the row holds its place until it lands. Null when a written thread is not loaded.
 */
export function threadDropSteps<T extends DropThread>(
  planned: PlannedThreadListDrop<T>,
  threadByKey: ReadonlyMap<string, T>,
): ThreadDropStep<T>[] | null {
  const { plan, thread } = planned;
  const steps: ThreadDropStep<T>[] = [];
  switch (plan.kind) {
    case "settle":
      return [{ kind: "settle", thread }];
    case "move-active":
      if (plan.unpin) steps.push({ kind: "unpin", thread });
      if (plan.unsettle) steps.push({ kind: "unsettle", thread });
      if (plan.unsnooze) steps.push({ kind: "unsnooze", thread });
      break;
    case "pin":
      steps.push({
        kind: "pin",
        thread,
        ...(plan.orderKey === undefined ? {} : { orderKey: plan.orderKey }),
      });
      break;
    case "reorder-pinned":
    case "none":
      break;
  }
  const writes =
    plan.kind === "pin" ? plan.extraAssignments : plan.kind === "none" ? [] : plan.assignments;
  for (const { id, orderKey } of writes) {
    const target = threadByKey.get(id);
    if (target === undefined) return null;
    steps.push(
      plan.kind === "move-active"
        ? { kind: "reorder", section: "active", thread: target, orderKey }
        : // An unpinned member of a pinned group has no key to reorder. The key pins it.
          target.pinnedAt == null
          ? { kind: "pin", thread: target, orderKey }
          : { kind: "reorder", section: "pinned", thread: target, orderKey },
    );
  }
  if (planned.group) steps.push({ kind: "group", thread, group: planned.group.to });
  return steps;
}

/**
 * The order to hold while a drop that stays in its section saves. A drop that changes section
 * shows once the server moves the row. So does one that pins or unpins a row on the way: the
 * hold expects the section to keep its rows, and cancels the drop's later steps when it does not.
 */
export function threadDropHeldOrder<T extends DropThread>(
  planned: PlannedThreadListDrop<T>,
  steps: readonly ThreadDropStep<T>[],
) {
  const { plan, target, source } = planned;
  if (source !== target.section) return null;
  if (steps.some((step) => step.kind === "pin" || step.kind === "unpin")) return null;
  if (plan.kind === "reorder-pinned")
    return { section: "pinned" as const, orderedIds: plan.order, assignments: plan.assignments };
  if (plan.kind === "move-active")
    return { section: "active" as const, orderedIds: plan.order, assignments: plan.assignments };
  return null;
}

/**
 * What dropping the dragged row (a thread or a group heading) on the sheet row under the finger
 * does, and the row the dropped rows land above (null: the end of `section`). An Active that sorts
 * itself keeps no hand-made order: a drop from another section only wakes, unpins or unsettles the
 * thread, and a drop within it only changes the thread's group.
 */
export function resolveThreadArrangementDrop<T extends EnvironmentThreadShell>(input: {
  readonly model: ThreadArrangementDropModel<T>;
  readonly activeKey: string;
  /** The row under the finger. The Settled section's "Show more" row counts as its header. */
  readonly overKey: string;
  readonly activeAutoSorted: boolean;
  /** False when Active lists flat, so a drop there cannot pick a group. */
  readonly activeGrouped: boolean;
  readonly reorderableKeys: ReadonlySet<string>;
  readonly configLoaded: (thread: T) => boolean;
  readonly groupsEnabled: (thread: T) => boolean;
}) {
  const { model, activeKey } = input;
  const overRow = model.rows.find((row) => row.key === input.overKey);
  const headerSection =
    overRow === undefined ? "settled" : overRow.kind === "header" ? overRow.section : null;
  let overId = overRow?.key ?? "";
  let target: ThreadDropTarget | null = null;
  if (headerSection === null) target = resolveThreadDropTarget(model.items, activeKey, overId);
  else {
    // A header takes the drop into its own section from either side, at the first slot there
    // that can hold the row. A grouped Active lists groups first, so that slot can sit below them.
    const headerId = threadArrangementHeaderId(headerSection);
    const headerIndex = model.items.findIndex((item) => threadDropItemId(item) === headerId);
    const activeIndex = model.items.findIndex((item) => threadDropItemId(item) === activeKey);
    const following: string[] = [];
    for (const item of model.items.slice(headerIndex + 1)) {
      // Above a group member, the row would join that group.
      if (item.kind === "thread" && item.group !== undefined) continue;
      following.push(threadDropItemId(item));
      if (item.kind === "marker") break;
    }
    // Dragged down, a drop lands below the row under it; dragged up, above it.
    const candidates = activeIndex > headerIndex ? following : [headerId, ...following];
    const draggingThread = model.threadByKey.has(activeKey);
    for (const candidate of candidates) {
      const found = resolveThreadDropTarget(model.items, activeKey, candidate);
      if (found?.section !== headerSection) continue;
      // A header names its section, not a group: a thread lands outside any group there.
      if (draggingThread && found.group !== null && headerSection !== "settled") continue;
      overId = candidate;
      target = found;
      break;
    }
  }
  const firstRowOf = (section: ArrangementSection) =>
    model.rows.find((row) => row.kind !== "header" && row.section === section)?.key ?? null;
  const heading = model.headings.get(activeKey);
  const thread = model.threadByKey.get(activeKey);
  if (target === null) return null;
  if (target.section === "active" && input.activeAutoSorted) {
    const source = model.sectionByKey.get(activeKey);
    if (!thread || !input.configLoaded(thread)) return null;
    if (source === "active") {
      if (!input.activeGrouped) return null;
      const to =
        target.group === null
          ? null
          : ([...model.headings.values()].find((candidate) => candidate.group.id === target.group)
              ?.group ?? null);
      if (
        (to?.id ?? null) === (thread.group?.id ?? null) ||
        !input.reorderableKeys.has(activeKey) ||
        !input.groupsEnabled(thread)
      )
        return null;
      const members = to ? (model.headings.get(`group:active:${to.id}`)?.members ?? []) : [];
      const last = members.at(-1);
      return {
        kind: "group" as const,
        section: "active" as const,
        thread,
        group: to,
        // A thread that joins lists after the group's members; one that leaves, first below them.
        before: last
          ? (model.rows[model.rows.findIndex((row) => row.key === dropKeyOf(last)) + 1]?.key ??
            null)
          : (model.activeOrder.find(
              (key) => key !== activeKey && !model.threadByKey.get(key)?.group,
            ) ?? null),
      };
    }
    return {
      kind: "lifecycle" as const,
      section: "active" as const,
      thread,
      before: firstRowOf("active"),
      group: thread.group ?? null,
    };
  }
  const planned = planThreadListDrop({
    items: model.items,
    activeKey,
    overId,
    threadByKey: model.threadByKey,
    sectionByKey: model.sectionByKey,
    headings: model.headings,
    pinnedOrder: model.pinnedOrder,
    activeOrder: model.activeOrder,
    pinnedKeysById: model.pinnedKeysById,
    activeKeysById: model.activeKeysById,
    reorderableKeys: input.reorderableKeys,
    supportsSettlement: input.configLoaded,
    groupsEnabled: input.groupsEnabled,
  });
  if (planned === null) return null;
  let before: string | null;
  if (target.section === "settled") before = firstRowOf("settled");
  else {
    const members = new Set(heading?.members.map(dropKeyOf));
    let next = target.rows.indexOf(activeKey) + 1;
    while (members.has(target.rows[next] ?? "")) next += 1;
    before = target.rows[next] ?? null;
  }
  const group = heading
    ? heading.group
    : planned.group
      ? planned.group.to
      : target.group === null
        ? null
        : (thread?.group ?? null);
  return { kind: "plan" as const, section: target.section, planned, before, group };
}

export type ThreadArrangementDrop<T extends EnvironmentThreadShell> = NonNullable<
  ReturnType<typeof resolveThreadArrangementDrop<T>>
>;
