import { describe, expect, it } from "vite-plus/test";
import type { SortingStrategy } from "@dnd-kit/sortable";
import {
  createSidebarSortingStrategy,
  restrictBelowSidebarLabel,
  sidebarGroupAtPointer,
} from "./Sidebar.drag";
import {
  SIDEBAR_UNSORTED_GROUP,
  sidebarGroupHeaderMarker,
  sidebarListItemId,
  type SidebarListItem,
  type SidebarSection,
} from "./Sidebar.logic";

const thread = (key: string, section: SidebarSection): SidebarListItem => ({
  kind: "thread",
  key,
  section,
});
const items: readonly SidebarListItem[] = [
  { kind: "marker", marker: "pinned-header" },
  thread("p1", "pinned"),
  thread("p2", "pinned"),
  { kind: "marker", marker: sidebarGroupHeaderMarker(SIDEBAR_UNSORTED_GROUP) },
  thread("a1", SIDEBAR_UNSORTED_GROUP),
  thread("a2", SIDEBAR_UNSORTED_GROUP),
];
const ROW = 40;

function layout(active: string, over: string): Parameters<SortingStrategy>[0] {
  let top = 100;
  const rects = items.map((item) => {
    const height = item.kind === "marker" && item.marker === "pinned-header" ? 0 : ROW;
    const rect = { top, height, bottom: top + height, left: 0, right: 260, width: 260 };
    top += height + 1;
    return rect;
  });
  const activeIndex = items.findIndex((item) => sidebarListItemId(item) === active);
  return {
    activeIndex,
    overIndex: items.findIndex((item) => sidebarListItemId(item) === over),
    activeNodeRect: rects[activeIndex]!,
    rects,
    index: 0,
  };
}

/** Each row's projected top, keyed by id, with hidden rows left out. */
function projectedTops(strategy: SortingStrategy, active: string, over: string) {
  const args = layout(active, over);
  const tops = new Map<string, number>();
  items.forEach((item, index) => {
    const transform = strategy({ ...args, index });
    if (transform?.scaleY === 0) return;
    tops.set(sidebarListItemId(item), args.rects[index]!.top + (transform?.y ?? 0));
  });
  return tops;
}

describe("sidebarGroupAtPointer", () => {
  it("picks the last header at or above the pointer, and Pinned above them all", () => {
    const headers = [{ section: SIDEBAR_UNSORTED_GROUP, top: 200 }];
    expect(sidebarGroupAtPointer(headers, 150)).toBe("pinned");
    expect(sidebarGroupAtPointer(headers, 200)).toBe(SIDEBAR_UNSORTED_GROUP);
    expect(sidebarGroupAtPointer(headers, 400)).toBe(SIDEBAR_UNSORTED_GROUP);
  });
});

describe("restrictBelowSidebarLabel", () => {
  it("keeps the dragged row below the Pinned label", () => {
    const args = {
      transform: { x: 0, y: -100, scaleX: 1, scaleY: 1 },
      containerNodeRect: { top: 100 },
      draggingNodeRect: { top: 150 },
    } as Parameters<typeof restrictBelowSidebarLabel>[0];
    expect(restrictBelowSidebarLabel(args, 24).y).toBe(-26);
    expect(
      restrictBelowSidebarLabel({ ...args, transform: { ...args.transform, y: 0 } }, 24).y,
    ).toBe(0);
  });
});

describe("createSidebarSortingStrategy", () => {
  it("does not move rows while disabled", () => {
    const strategy = createSidebarSortingStrategy({ items, enabled: false });
    expect(strategy({ ...layout("a1", "p1"), index: 1 })).toEqual({
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
    });
  });

  it("previews a pinned row joining the threads at its sorted rank", () => {
    const strategy = createSidebarSortingStrategy({
      items,
      groupOrder: () => ["a1", "p1", "a2"],
    });
    const tops = projectedTops(strategy, "p1", "a1");
    expect(tops.get("p2")!).toBeLessThan(tops.get("a1")!);
    expect(tops.get("a1")!).toBeLessThan(tops.get("a2")!);
  });

  it("previews a thread joining Pinned in the dragged order", () => {
    const strategy = createSidebarSortingStrategy({ items });
    const tops = projectedTops(strategy, "a2", "p1");
    // The dragged row stays under the pointer; the rows it passes make room.
    expect(tops.get("p1")!).toBeGreaterThan(layout("a2", "p1").rects[1]!.top);
    expect(tops.get("a1")!).toBeGreaterThan(tops.get("p2")!);
  });
});
