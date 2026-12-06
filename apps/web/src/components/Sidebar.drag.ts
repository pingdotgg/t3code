import { closestCenter, type CollisionDetection, type Modifier } from "@dnd-kit/core";
import { verticalListSortingStrategy, type SortingStrategy } from "@dnd-kit/sortable";
import {
  resolveSidebarDropTarget,
  sidebarListItemId,
  sidebarListItemSection,
  type SidebarListItem,
  type SidebarSection,
} from "./Sidebar.logic";

const stationary = { x: 0, y: 0, scaleX: 1, scaleY: 1 };
const hidden = { ...stationary, scaleY: 0 };
type Layout = Parameters<SortingStrategy>[0];

const isGroupHeader = (item: SidebarListItem) =>
  item.kind === "marker" && item.marker !== "pinned-header";

export function restrictBelowSidebarLabel(
  { transform, containerNodeRect, draggingNodeRect }: Parameters<Modifier>[0],
  offset: number,
) {
  if (!containerNodeRect || !draggingNodeRect) return transform;
  const minimumY = containerNodeRect.top + offset - draggingNodeRect.top;
  return transform.y < minimumY ? { ...transform, y: minimumY } : transform;
}

/** The group under the pointer: the last header at or above it, or Pinned above them all. */
export function sidebarGroupAtPointer(
  headers: ReadonlyArray<{ readonly section: SidebarSection; readonly top: number }>,
  pointerY: number,
): SidebarSection {
  let section: SidebarSection = "pinned";
  for (const header of headers) {
    if (header.top > pointerY) break;
    section = header.section;
  }
  return section;
}

/**
 * Group headers decide the destination group from the pointer, since dnd-kit's nearest center
 * can sit in the neighboring group. Moving the row then shifts headers away from the pointer,
 * so the choice holds under a still pointer.
 */
export function createSidebarCollisionDetection(
  isValidTarget: (id: string) => boolean,
  options: { items?: readonly SidebarListItem[] } = {},
): CollisionDetection {
  const validity = new Map<string, boolean>();
  const sections = new Map<string, SidebarSection | null>();
  const headerIds = (options.items ?? []).flatMap((item) =>
    isGroupHeader(item) ? [[sidebarListItemId(item), sidebarListItemSection(item)] as const] : [],
  );
  return (args) => {
    let collisions = closestCenter(args);
    const pointer = args.pointerCoordinates;
    const items = options.items;
    if (items && pointer && headerIds.length > 0) {
      const headers = headerIds.flatMap(([id, section]) => {
        const rect = args.droppableContainers
          .find((container) => container.id === id)
          ?.node.current?.getBoundingClientRect();
        return rect ? [{ section, top: rect.top }] : [];
      });
      const desired = sidebarGroupAtPointer(headers, pointer.y);
      const target = collisions.find((collision) => {
        const id = String(collision.id);
        if (!sections.has(id)) {
          sections.set(
            id,
            resolveSidebarDropTarget(items, String(args.active.id), id)?.section ?? null,
          );
        }
        return sections.get(id) === desired;
      });
      if (target) collisions = [target, ...collisions.filter((collision) => collision !== target)];
    }
    const nearest = collisions[0];
    if (!nearest || nearest.id === args.active.id) {
      return collisions;
    }
    const id = String(nearest.id);
    const valid = validity.get(id) ?? isValidTarget(id);
    validity.set(id, valid);
    return valid ? collisions : collisions.filter((collision) => collision.id === args.active.id);
  };
}

/**
 * Projects the list as it would look after the drop: the row leaves its group and joins the
 * target one at its rank there. Pinned rows keep the dragged order; groups keep their sort.
 */
export function createSidebarSortingStrategy(input: {
  items: readonly SidebarListItem[];
  enabled?: boolean;
  /** A group's sorted keys with the dragged row placed in it; missing places it first. */
  groupOrder?: (section: SidebarSection) => readonly string[] | undefined;
  boundaryLabelHeight?: number;
}): SortingStrategy {
  if (input.enabled === false) return () => stationary;
  const { items } = input;
  const indices = new Map(items.map((item, index) => [sidebarListItemId(item), index]));
  let previous: Pick<Layout, "rects" | "activeIndex" | "overIndex"> | undefined;
  let transforms: ReturnType<SortingStrategy>[] | null = [];

  function project({ rects, activeIndex, overIndex }: Layout) {
    const active = items[activeIndex];
    const over = items[overIndex] ?? active;
    if (active?.kind !== "thread" || !over || !rects[0]) return [];
    const target = resolveSidebarDropTarget(items, active.key, sidebarListItemId(over));
    if (!target) return [];
    const order =
      target.section === "pinned" ? target.pinnedOrder : input.groupOrder?.(target.section);
    const ranks = new Map(order?.map((key, index) => [key, index]));
    const rank = ranks.get(active.key) ?? Number.NEGATIVE_INFINITY;
    const projected: SidebarListItem[] = [];
    let inTarget = false;
    let placed = false;
    const place = () => {
      if (inTarget && !placed) {
        projected.push({ ...active, section: target.section });
        placed = true;
      }
    };
    for (const item of items) {
      if (item.kind === "marker") {
        place();
        projected.push(item);
        inTarget = sidebarListItemSection(item) === target.section;
        continue;
      }
      if (item.key === active.key) continue;
      if (inTarget && !placed && (ranks.get(item.key) ?? Number.POSITIVE_INFINITY) > rank) {
        place();
      }
      projected.push(item);
    }
    place();
    const labelHeight = input.boundaryLabelHeight ?? 0;
    const result = items.map(() => hidden);
    let top = rects[0].top;
    for (const item of projected) {
      const index = indices.get(sidebarListItemId(item));
      const rect = index === undefined ? undefined : rects[index];
      if (index !== undefined && rect) result[index] = { ...stationary, y: top - rect.top };
      const height =
        item.kind === "marker" && item.marker === "pinned-header"
          ? labelHeight
          : (rect?.height ?? 0);
      top += height + 1;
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
    return transforms === null
      ? verticalListSortingStrategy(args)
      : (transforms[args.index] ?? stationary);
  };
}
