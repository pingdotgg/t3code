import { closestCenter, type CollisionDetection, type Modifier } from "@dnd-kit/core";
import type { SortingStrategy } from "@dnd-kit/sortable";
import {
  resolveSidebarDropTarget,
  resolveSnoozedGroupDrop,
  sidebarListItemId,
  sidebarMarkerId,
  type SidebarListItem,
  type SidebarListMarker,
  type SidebarSection,
} from "./Sidebar.logic";

const stationary = { x: 0, y: 0, scaleX: 1, scaleY: 1 };
const hidden = { ...stationary, scaleY: 0 };
// A row re-renders when its transform is a new object. Most rows keep their offset when the drop
// slot changes, so each offset has one object.
const offsets = new Map<number, typeof stationary>([[0, stationary]]);
function offsetBy(y: number) {
  let offset = offsets.get(y);
  if (!offset) {
    if (offsets.size > 2000) offsets.clear();
    offsets.set(y, (offset = { ...stationary, y }));
  }
  return offset;
}
type Row = Exclude<SidebarListItem, { kind: "marker" }>;
type Layout = Parameters<SortingStrategy>[0];
const isShelfHeader = (item: SidebarListItem | undefined) =>
  item?.kind === "marker" &&
  (item.marker === "working-header" ||
    item.marker === "snoozed-header" ||
    item.marker === "settled-header");

const awakeSection = (section: SidebarSection) => section === "pinned" || section === "active";

const endsSection = (item: SidebarListItem) =>
  item.kind === "marker" &&
  (item.marker === "pinned-divider" || item.marker === "idle-header" || isShelfHeader(item));

const hasMarker = (items: readonly SidebarListItem[], marker: SidebarListMarker) =>
  items.some((item) => item.kind === "marker" && item.marker === marker);

/** The heading that ends Pinned and Active. Working does so only where no Idle list follows it. */
function isEndShelf(items: readonly SidebarListItem[]) {
  const workingInside = hasMarker(items, "idle-header");
  return (item: SidebarListItem) =>
    isShelfHeader(item) &&
    !(workingInside && item.kind === "marker" && item.marker === "working-header");
}

/**
 * The row a dragged group is over. The block can be taller than the room it has to travel, so its
 * leading edge picks the slot. Out of Snoozed it wakes at the end of the groups until it passes one.
 */
function groupDragOver(
  items: readonly SidebarListItem[],
  heading: Extract<Row, { kind: "group" }>,
  { droppableRects: rects, collisionRect }: Parameters<CollisionDetection>[0],
  valid: (id: string) => boolean,
) {
  const home = rects.get(heading.key);
  if (!home) return heading.key;
  const start = items.indexOf(heading);
  let end = start + 1;
  let height = home.height;
  for (let item = items[end]; item?.kind === "thread" && item.group === heading.group;) {
    height = Math.max(height, (rects.get(item.key)?.bottom ?? home.bottom) - home.top);
    item = items[++end];
  }
  const up = collisionRect.top < home.top;
  const edge = collisionRect.top + (up ? 0 : height);
  const snoozed = heading.section === "snoozed";
  if (snoozed && !up) return heading.key;
  // Its awake half, which it joins wherever it leaves the shelf.
  const half = snoozed
    ? items.find(
        (item) =>
          item.kind === "group" && item.group === heading.group && awakeSection(item.section),
      )
    : undefined;
  const groupsEnd = snoozed
    ? items.findIndex(
        (item) =>
          item.kind === "marker" &&
          (item.marker === "working-header" || item.marker === "idle-header"),
      )
    : -1;
  let woken = false;
  // The rows whose middle the edge crossed, nearest first.
  const crossed: string[] = [];
  for (let index = up ? start - 1 : end; index >= 0 && index < items.length; index += up ? -1 : 1) {
    const item = items[index]!;
    const divider = item.kind === "marker" && item.marker === "pinned-divider";
    if (!snoozed && endsSection(item) && !divider) break;
    const id = sidebarListItemId(item);
    const rect = rects.get(id);
    // A heading that is not shown has no width, and measures as if it were at the window's top.
    if (!rect || rect.width === 0) continue;
    // The divider follows right under a group that is last in Pinned, so leaving takes all of it.
    const middle = divider && !up ? rect.bottom : rect.top + rect.height / 2;
    if (up ? middle < edge : middle > edge) break;
    woken ||= item.kind === "marker" && item.marker === "snoozed-header";
    if (!snoozed || index <= groupsEnd) crossed.push(id);
  }
  if (woken && half) {
    const id = sidebarListItemId(half);
    return valid(id) ? id : heading.key;
  }
  const shelfExit = woken && groupsEnd >= 0 ? sidebarListItemId(items[groupsEnd]!) : undefined;
  return (
    crossed.findLast(valid) ??
    (shelfExit !== undefined && valid(shelfExit) ? shelfExit : heading.key)
  );
}

export function restrictBelowSidebarLabel(
  { transform, containerNodeRect, draggingNodeRect }: Parameters<Modifier>[0],
  offset: number,
) {
  if (!containerNodeRect || !draggingNodeRect) return transform;
  const minimumY = containerNodeRect.top + offset - draggingNodeRect.top;
  return transform.y < minimumY ? { ...transform, y: minimumY } : transform;
}

/**
 * Keeps the rows a lifted group heading carries above the end of the scroll content, measured at
 * pickup. Carried rows past it grow the scroll range, and autoscroll then chases them without end.
 */
export function restrictCarriedRowsToScrollContent(
  {
    transform,
    draggingNodeRect,
    scrollableAncestors,
    scrollableAncestorRects,
  }: Parameters<Modifier>[0],
  carried: { height: number; contentHeight: number } | null,
) {
  const scroller = scrollableAncestors[0];
  const bounds = scrollableAncestorRects[0];
  if (!carried || !scroller || !bounds || !draggingNodeRect) return transform;
  // Modifiers see the on-screen offset; dnd-kit adds the scroll delta afterwards.
  const contentBottom = bounds.top + carried.contentHeight - scroller.scrollTop;
  const maximumY = contentBottom - carried.height - draggingNodeRect.bottom;
  return transform.y > maximumY ? { ...transform, y: maximumY } : transform;
}

type Rects = Parameters<CollisionDetection>[0]["droppableRects"];

/** The heading of the snoozed group at `y`, where the list rests before rows make room. */
function snoozedGroupAt(items: readonly SidebarListItem[], rects: Rects, y: number) {
  for (const [index, item] of items.entries()) {
    if (item.kind !== "group" || item.section !== "snoozed") continue;
    const heading = rects.get(item.key);
    if (!heading || heading.width === 0 || y < heading.top) continue;
    let { bottom } = heading;
    for (let next = index + 1; ; next += 1) {
      const member = items[next];
      if (member?.kind !== "thread" || member.group !== item.group) break;
      bottom = Math.max(bottom, rects.get(member.key)?.bottom ?? bottom);
    }
    if (y <= bottom) return item.key;
  }
  return null;
}

/** The list as a stack drag shows it: only the lifted row of the selection keeps a place. */
const withoutStacked = (
  items: readonly SidebarListItem[],
  stacked: ReadonlySet<string>,
  activeKey?: string,
) =>
  items.filter(
    (item) => item.kind !== "thread" || item.key === activeKey || !stacked.has(item.key),
  );

/** Whether free space holds the bottom shelves in place when the rows above them shrink. */
function shelfFloats(items: readonly SidebarListItem[], rects: Rects) {
  const shelf = items.findIndex(isEndShelf(items));
  const [header, above] = items
    .slice(0, shelf + 1)
    .toReversed()
    .flatMap((item) => rects.get(sidebarListItemId(item)) ?? []);
  return header !== undefined && above !== undefined && header.top > above.bottom + 1;
}

function closeStackedGaps(
  items: readonly SidebarListItem[],
  rects: Rects,
  stacked: ReadonlySet<string>,
  activeKey: string,
): Rects {
  const result: Rects = new Map(rects);
  const endsList = isEndShelf(items);
  const floats = shelfFloats(items, rects);
  let shift = 0;
  for (const item of items) {
    if (floats && endsList(item)) break;
    const id = sidebarListItemId(item);
    const rect = rects.get(id);
    if (!rect) continue;
    if (item.kind === "thread" && item.key !== activeKey && stacked.has(item.key)) {
      shift += rect.height + 1;
      result.delete(id);
    } else if (shift > 0) {
      const { left, right, width, height } = rect;
      result.set(id, {
        left,
        right,
        width,
        height,
        top: rect.top - shift,
        bottom: rect.bottom - shift,
      });
    }
  }
  return result;
}

export function createSidebarCollisionDetection(
  isValidTarget: (id: string) => boolean,
  options: {
    items?: readonly SidebarListItem[];
    activationY?: number | null;
    /** The dragged selection. Its other rows leave the list, so the rows under them move up. */
    stacked?: ReadonlySet<string> | undefined;
    /** Whether the snoozed group under this heading takes the drag. */
    joins?: (headingId: string) => boolean;
  } = {},
): CollisionDetection {
  const validity = new Map<string, boolean>();
  const { items, activationY, stacked, joins } = options;
  const dividerId = sidebarMarkerId("pinned-divider");
  const divider = items?.findIndex((item) => sidebarListItemId(item) === dividerId) ?? -1;
  const shelf = items?.findIndex(isEndShelf(items)) ?? -1;
  const shelfId = items && shelf >= 0 ? sidebarListItemId(items[shelf]!) : null;
  const settledId = sidebarMarkerId("settled-header");
  let previousY = activationY;
  let previousTop: number | undefined;
  let section: "pinned" | "active" | undefined;
  let leftHome = false;
  let measured: Rects | undefined;
  let closed: Rects | undefined;
  return (input) => {
    let args = input;
    const home = input.droppableRects.get(input.active.id);
    if (stacked && items) {
      const { pointerCoordinates: pointer } = input;
      // Closing the gaps can put another row under a card that has not moved yet.
      if (!leftHome && pointer && home && pointer.y >= home.top && pointer.y <= home.bottom)
        return [{ id: input.active.id }];
      leftHome = true;
      if (!closed || measured !== input.droppableRects) {
        measured = input.droppableRects;
        closed = closeStackedGaps(items, measured, stacked, String(input.active.id));
      }
      args = {
        ...input,
        droppableRects: closed,
        droppableContainers: input.droppableContainers.filter(
          ({ id }) => id === input.active.id || !stacked.has(String(id)),
        ),
      };
    }
    const { active, pointerCoordinates: pointer, droppableRects: rects, collisionRect } = args;
    const source = items?.find(
      (item): item is Row => item.kind !== "marker" && item.key === active.id,
    );
    const boundary = args.droppableContainers
      .find((container) => container.id === dividerId)
      ?.node.current?.querySelector(".sidebar-drag-boundary-label")
      ?.getBoundingClientRect();
    let nearest: string | number | undefined;
    const liveTop = (id: string) =>
      args.droppableContainers
        .find((container) => container.id === id)
        ?.node.current?.getBoundingClientRect().top;
    const valid = (id: string) => {
      const known = validity.get(id) ?? isValidTarget(id);
      validity.set(id, known);
      return known;
    };
    const joined = items && pointer && joins ? snoozedGroupAt(items, rects, pointer.y) : null;
    if (joined !== null && joins!(joined)) return [{ id: joined }];
    if (items && source?.kind === "group")
      return [{ id: groupDragOver(items, source, args, valid) }];
    if (items && pointer && boundary && source && divider >= 0) {
      section ??= source.section === "pinned" ? "pinned" : "active";
      // Scroll moves the pointer through the list too. Opening a gap moves only the label.
      const top = rects.get(sidebarMarkerId("pinned-header"))?.top ?? 0;
      const delta = pointer.y - (previousY ?? pointer.y) - (top - (previousTop ?? top));
      previousY = pointer.y;
      previousTop = top;
      if (delta < 0 && pointer.y <= boundary.bottom) section = "pinned";
      else if (delta > 0 && pointer.y >= boundary.top) section = "active";

      const shelfTop = shelfId === null ? undefined : liveTop(shelfId);
      // The divider itself is a slot on the far side of the source.
      const firstActive = divider + (source.section === "pinned" ? 0 : 1);
      const from = section === "pinned" ? 0 : firstActive;
      const fromShelf = source.section === "settled" || source.section === "snoozed";
      const to = section === "pinned" ? firstActive : shelf + (fromShelf ? 1 : 0);
      if (section === "pinned" || (shelfTop !== undefined && pointer.y < shelfTop)) {
        const y = collisionRect.top + collisionRect.height / 2;
        let distance = Infinity;
        for (let i = from; i < to; i++) {
          const id = sidebarListItemId(items[i]!);
          const rect = rects.get(id);
          if (!rect) continue;
          const next = Math.abs(rect.top + rect.height / 2 - y);
          if (next > distance) break;
          nearest = id;
          distance = next;
        }
      }
    }
    nearest ??= closestCenter(args)[0]?.id;
    if (nearest === undefined) return [];
    if (nearest === active.id || valid(String(nearest))) return [{ id: nearest }];
    // In a short list the card stops at the list's end with its middle still nearer to the shelf
    // above Settled, which takes no drops. The pointer reaches Settled where the card cannot.
    // Settled moves up into the row's own place while it is the target, so that place is left out.
    if (pointer && source && source.section !== "settled" && valid(settledId)) {
      const settledTop = liveTop(settledId);
      const atHome = home !== undefined && pointer.y >= home.top && pointer.y <= home.bottom;
      if (settledTop !== undefined && pointer.y >= settledTop && !atHome)
        return [{ id: settledId }];
    }
    return [{ id: active.id }];
  };
}

/** A section header's height in px at the default font size. */
export const SIDEBAR_SECTION_HEADER_HEIGHT = 40;

export function createSidebarSortingStrategy(input: {
  items: readonly SidebarListItem[];
  enabled?: boolean;
  /** The dragged selection, which moves as one card. */
  stacked?: ReadonlySet<string> | undefined;
  settledOrder: readonly string[];
  settledExpanded: boolean;
  threadOrder?: readonly string[];
  settledVisibleCount?: number;
  routeThreadKey?: string | null;
  snoozedThreadCount?: number;
  cardHeight?: number;
  slimHeight?: number;
}): SortingStrategy {
  if (input.enabled === false) return () => stationary;
  const { items } = input;
  const endsList = isEndShelf(items);
  const indices = new Map(items.map((item, index) => [sidebarListItemId(item), index]));
  let previous: Pick<Layout, "rects" | "activeIndex" | "overIndex"> | undefined;
  let transforms: ReturnType<SortingStrategy>[] = [];

  let threadOrderIndex: Map<string, number> | undefined;

  /** Threads that wake together list in the order the threads came in. */
  function snoozedSlot(rows: readonly Row[], group: string | null, key: string) {
    const heading = rows.findIndex((item) => item.kind === "group" && item.group === group);
    if (heading < 0) return -1;
    threadOrderIndex ??= new Map(input.threadOrder?.map((id, index) => [id, index]));
    const own = threadOrderIndex.get(key) ?? -1;
    let slot = heading + 1;
    for (let item = rows[slot]; item?.kind === "thread" && item.group === group;) {
      if (own >= 0 && (threadOrderIndex.get(item.key) ?? -1) > own) break;
      item = rows[++slot];
    }
    return slot;
  }

  function project({ rects, activeIndex, overIndex }: Layout) {
    const active = items[activeIndex];
    const over = items[overIndex] ?? active;
    if (!active || active.kind === "marker" || !over || !rects[0]) return [];
    const { stacked } = input;
    const joined = resolveSnoozedGroupDrop(
      items,
      active.key,
      sidebarListItemId(over),
      stacked !== undefined,
    );
    // A group that joins its other half lands in rows that are there already.
    if (
      active.kind === "group" &&
      over.kind === "group" &&
      over !== active &&
      over.group === active.group
    )
      return [];
    const target = joined
      ? { ...joined, rows: [] }
      : resolveSidebarDropTarget(
          stacked ? withoutStacked(items, stacked, active.key) : items,
          active.key,
          sidebarListItemId(over),
          stacked !== undefined,
        );
    if (!target) return [];
    // A heading drags its members with it.
    const block: Row[] = [active];
    if (active.kind === "group") {
      for (const item of items.slice(activeIndex + 1)) {
        if (item.kind !== "thread" || item.group !== active.group) break;
        block.push(item);
      }
    }
    const groups: Record<SidebarSection, Row[]> = {
      pinned: [],
      active: [],
      working: [],
      snoozed: [],
      settled: [],
    };
    const leaves = (key: string) => key === active.key || stacked?.has(key) === true;
    let cardHeight = input.cardHeight;
    let slimHeight = input.slimHeight;
    let headerScale: number | undefined;
    for (const [index, item] of items.entries()) {
      if (item.kind === "marker") {
        if (isShelfHeader(item)) {
          const height = rects[index]?.height;
          if (height) headerScale ??= height / SIDEBAR_SECTION_HEADER_HEIGHT;
        }
        continue;
      }
      if (item.kind === "thread" && item.hidden) continue;
      // Rows under a group heading have their own height.
      if (item.kind === "thread" && item.group === undefined) {
        if (item.section === "pinned" || item.section === "active" || item.section === "working")
          cardHeight ??= rects[index]?.height;
        else slimHeight ??= rects[index]?.height;
      }
      // A heading whose last listed member is leaving has no row after the drop.
      const emptied =
        item.kind === "group" &&
        active.kind === "thread" &&
        (target.section !== item.section || target.group !== item.group) &&
        !items.some(
          (other) =>
            other.kind === "thread" &&
            !leaves(other.key) &&
            other.group === item.group &&
            other.section === item.section,
        );
      const inStack = item.kind === "thread" && leaves(item.key);
      if (!block.includes(item) && !inStack && !emptied) groups[item.section].push(item);
    }
    const scale =
      slimHeight !== undefined ? slimHeight / 36 : (headerScale ?? (cardHeight ?? 82) / 82);
    cardHeight ??= 82 * scale;
    slimHeight ??= 36 * scale;
    const group = groups[target.section];
    const order = target.section === "settled" ? input.settledOrder : target.rows;
    const ranks = new Map(order.map((key, index) => [key, index]));
    const rank = ranks.get(active.key) ?? Number.POSITIVE_INFINITY;
    // The settled order has no headings. There, a thread that sorts first in a group goes above it.
    let index = group.findIndex(
      (item) =>
        (ranks.get(item.key) ?? (item.kind === "group" ? -1 : Number.POSITIVE_INFINITY)) > rank,
    );
    if (target.section === "snoozed") index = snoozedSlot(group, target.group, active.key);
    const heading = group[index - 1];
    if (target.section === "settled" && heading?.kind === "group" && heading.group !== target.group)
      index -= 1;
    group.splice(
      index < 0 ? group.length : index,
      0,
      ...block.flatMap((item) =>
        item.kind === "thread" && item.hidden
          ? []
          : active.kind === "thread"
            ? [
                {
                  kind: "thread" as const,
                  key: item.key,
                  section: target.section,
                  ...(target.group ? { group: target.group } : {}),
                },
              ]
            : [{ ...item, section: target.section }],
      ),
    );
    const settledOrder = (
      input.settledOrder.length > 0 ? input.settledOrder : groups.settled.map((item) => item.key)
    ).filter((key) =>
      key === active.key ? target.section === "settled" : stacked?.has(key) !== true,
    );
    const visible = input.settledExpanded
      ? settledOrder.slice(0, input.settledVisibleCount ?? settledOrder.length)
      : [];
    const routeKey = input.routeThreadKey;
    if (routeKey && settledOrder.includes(routeKey) && !visible.includes(routeKey)) {
      visible.push(routeKey);
    }
    // The settled order names threads only, so a shelf with group headings keeps its rows as listed.
    if (!groups.settled.some((item) => item.kind === "group")) {
      groups.settled = visible.map((key) => ({ kind: "thread", key, section: "settled" }));
    }
    const projected: SidebarListItem[] = [];
    const marker = (name: SidebarListMarker) => projected.push({ kind: "marker", marker: name });
    const section = (name: "active" | "settled") => {
      if (groups[name].length > 0) projected.push(...groups[name]);
      else marker(`${name}-placeholder`);
    };
    marker("pinned-header");
    projected.push(...groups.pinned);
    marker("pinned-divider");
    const listsIdle = hasMarker(items, "idle-header");
    if (listsIdle) {
      if (hasMarker(items, "groups-header")) marker("groups-header");
      projected.push(...groups.active.filter((item) => item.group !== undefined));
      groups.active = groups.active.filter((item) => item.group === undefined);
    } else section("active");
    if (hasMarker(items, "working-header")) {
      marker("working-header");
      projected.push(...groups.working);
    }
    if (listsIdle) {
      marker("idle-header");
      section("active");
    }
    const leavingSnoozed = items.filter(
      (item) =>
        item.kind === "thread" &&
        item.section === "snoozed" &&
        (block.includes(item) || leaves(item.key)),
    ).length;
    if (
      groups.snoozed.length > 0 ||
      ((input.snoozedThreadCount ?? 0) > leavingSnoozed &&
        items.some((item) => item.kind === "marker" && item.marker === "snoozed-header"))
    ) {
      marker("snoozed-header");
      projected.push(...groups.snoozed);
    }
    marker("settled-header");
    section("settled");
    const heights = projected.map((item) => {
      const index = indices.get(sidebarListItemId(item));
      const rect = index === undefined ? undefined : rects[index];
      const fallback =
        item.kind === "thread" &&
        item.group === undefined &&
        (item.section === "pinned" || item.section === "active" || item.section === "working")
          ? cardHeight
          : slimHeight;
      const moved =
        item.kind === "thread" && item.key === active.key && active.section !== item.section;
      if (
        item.kind === "marker" &&
        (item.marker === "pinned-header" || item.marker === "pinned-divider")
      ) {
        // Each boundary cancels the list's 1px gap with a negative margin.
        return (rect?.height ?? 0) - 1;
      }
      // A group drag shows no drop hints, so its placeholders keep their empty height.
      return item.kind === "marker" && item.marker.endsWith("placeholder")
        ? active.kind === "group"
          ? (rect?.height ?? 0)
          : slimHeight
        : moved
          ? fallback
          : (rect?.height ?? fallback);
    });
    const firstShelf = items.findIndex(endsList);
    const shelfRect = rects[firstShelf];
    // Collapsed group members mount no row, so their rects are holes.
    const beforeShelf = rects.slice(0, firstShelf).findLast(Boolean);
    const lastRect = rects.findLast(Boolean);
    let shelfSpace =
      shelfRect && beforeShelf && lastRect && shelfRect.top > beforeShelf.bottom + 1
        ? Math.max(
            0,
            lastRect.bottom - rects[0].top - heights.reduce((sum, height) => sum + height + 1, -1),
          )
        : 0;
    const result = items.map(() => hidden);
    let top = rects[0].top;
    for (const [projectedIndex, item] of projected.entries()) {
      if (endsList(item)) {
        top += shelfSpace;
        shelfSpace = 0;
      }
      const index = indices.get(sidebarListItemId(item));
      const rect = index === undefined ? undefined : rects[index];
      if (index !== undefined && rect) result[index] = offsetBy(top - rect.top);
      top += heights[projectedIndex]! + 1;
    }
    result[activeIndex] = stationary;
    return result;
  }

  return (args) => {
    if (
      previous?.rects !== args.rects ||
      previous.activeIndex !== args.activeIndex ||
      previous.overIndex !== args.overIndex
    ) {
      previous = args;
      transforms = project(args);
    }
    return transforms[args.index] ?? stationary;
  };
}
