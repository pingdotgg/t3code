import { CHAT_THREAD_TAG } from "@t3tools/contracts";
import type { SortingStrategy } from "@dnd-kit/sortable";
import { describe, expect, it } from "vite-plus/test";
import { createSidebarSortingStrategy } from "../../components/Sidebar.drag";
import {
  planSidebarThreadDrop,
  resolveSidebarDropTarget,
  resolveSidebarDropVerb,
  resolveSidebarThreadSection,
  sidebarListItemId,
  sidebarMarkerId,
  type SidebarListItem,
  type SidebarListMarker,
  type SidebarSection,
} from "../../components/Sidebar.logic";
import { makeThreadFixture } from "../../test-fixtures";
import { isWorkerSidebarThread, WORKERS_SHELF_EXPANDED_KEY } from "./workersShelf";

const threadItem = (key: string, section: SidebarSection): SidebarListItem => ({
  kind: "thread",
  key,
  section,
});
const marker = (name: SidebarListMarker): SidebarListItem => ({ kind: "marker", marker: name });

describe("workersShelf domain predicate", () => {
  it("uses the fork localStorage key", () => {
    expect(WORKERS_SHELF_EXPANDED_KEY).toBe("t3code:fork:sidebar-workers-expanded");
  });

  it("treats Chat-tagged threads as non-workers and all non-Chat threads as workers", () => {
    const base = makeThreadFixture();
    const chatThread = { ...base, source: { ...base.source, tags: [CHAT_THREAD_TAG] } };
    const multiTagChat = { ...base, source: { ...base.source, tags: ["ops", CHAT_THREAD_TAG] } };
    const classicEmptyTags = { ...base, source: { ...base.source, tags: [] } };
    const classicNoTags = { ...base, source: { ...base.source, tags: undefined } };
    const scheduledNonChat = { ...base, source: { ...base.source, tags: ["scheduled"] } };

    expect(isWorkerSidebarThread(chatThread)).toBe(false);
    expect(isWorkerSidebarThread(multiTagChat)).toBe(false);
    expect(isWorkerSidebarThread(classicEmptyTags)).toBe(true);
    expect(isWorkerSidebarThread(classicNoTags)).toBe(true);
    expect(isWorkerSidebarThread(scheduledNonChat)).toBe(true);
  });
});

describe("resolveSidebarThreadSection with worker flag", () => {
  it("routes non-Chat threads to workers while preserving snoozed > settled > pinned > worker > active precedence", () => {
    expect(
      resolveSidebarThreadSection({ snoozed: false, settled: false, pinned: false, worker: true }),
    ).toBe("workers");
    expect(
      resolveSidebarThreadSection({ snoozed: false, settled: false, pinned: false, worker: false }),
    ).toBe("active");
    expect(resolveSidebarThreadSection({ snoozed: false, settled: false, pinned: false })).toBe(
      "active",
    );
    expect(
      resolveSidebarThreadSection({ snoozed: false, settled: false, pinned: true, worker: true }),
    ).toBe("pinned");
    expect(
      resolveSidebarThreadSection({ snoozed: false, settled: true, pinned: true, worker: true }),
    ).toBe("settled");
    expect(
      resolveSidebarThreadSection({ snoozed: true, settled: true, pinned: true, worker: true }),
    ).toBe("snoozed");
  });
});

describe("workers shelf drag and drop logic", () => {
  const items: readonly SidebarListItem[] = [
    marker("pinned-header"),
    threadItem("p1", "pinned"),
    marker("pinned-divider"),
    marker("active-placeholder"),
    threadItem("a1", "active"),
    threadItem("a2", "active"),
    marker("workers-header"),
    threadItem("w1", "workers"),
    marker("settled-header"),
    marker("settled-placeholder"),
    threadItem("s1", "settled"),
  ];

  it("rejects drops into the workers shelf and stops active order collection at workers-header", () => {
    expect(resolveSidebarDropTarget(items, "a1", sidebarMarkerId("workers-header"))).toBeNull();
    expect(resolveSidebarDropTarget(items, "a1", "w1")).toBeNull();

    const activeReorder = resolveSidebarDropTarget(items, "a1", "a2");
    expect(activeReorder).toEqual({
      section: "active",
      pinnedOrder: ["p1"],
      activeOrder: ["a2", "a1"],
    });

    const settleDrop = resolveSidebarDropTarget(items, "a1", sidebarMarkerId("settled-header"));
    expect(settleDrop).toEqual({
      section: "settled",
      pinnedOrder: ["p1"],
      activeOrder: ["a2"],
    });
  });

  it("returns no drop verb for targets in workers and no drop plan when dragging from workers", () => {
    expect(resolveSidebarDropVerb("active", "workers")).toBeNull();
    expect(resolveSidebarDropVerb("pinned", "workers")).toBeNull();
    expect(resolveSidebarDropVerb("settled", "workers")).toBeNull();

    const plan = planSidebarThreadDrop({
      activeKey: "w1",
      activeSection: "workers",
      target: { section: "pinned", pinnedOrder: ["w1", "p1"], activeOrder: ["a1", "a2"] },
      pinnedOrder: ["p1"],
      pinnedKeysById: new Map([["p1", "a0"]]),
      activeOrder: ["a1", "a2"],
      activeKeysById: new Map(),
    });
    expect(plan).toEqual({ kind: "none" });
  });

  it("preserves workers-header and anchors bottom shelf space during drag sorting projection", () => {
    let top = 100;
    const rects = items.map((item) => {
      const height =
        item.kind === "thread"
          ? item.section === "pinned" || item.section === "active"
            ? 82
            : 36
          : item.marker === "pinned-header" ||
              item.marker === "pinned-divider" ||
              item.marker.endsWith("placeholder")
            ? 0
            : 32;
      if (item.kind === "marker" && item.marker === "workers-header") {
        top += 120; // Simulated mt-auto gap before the first bottom shelf
      }
      const rect = { top, height, bottom: top + height, left: 0, right: 260, width: 260 };
      top += height + 1;
      return rect;
    });

    const strategy = createSidebarSortingStrategy({
      items,
      settledOrder: ["s1"],
      settledExpanded: true,
      boundaryLabelHeight: 24,
    });
    const activeIndex = items.findIndex((item) => sidebarListItemId(item) === "a1");
    const overIndex = items.findIndex((item) => sidebarListItemId(item) === "a2");
    const args = {
      activeIndex,
      overIndex,
      activeNodeRect: rects[activeIndex]!,
      rects,
      index: 0,
    } satisfies Parameters<SortingStrategy>[0];

    const workersHeaderIndex = items.findIndex(
      (item) => item.kind === "marker" && item.marker === "workers-header",
    );
    const workerRowIndex = items.findIndex((item) => sidebarListItemId(item) === "w1");
    const workersHeaderTransform = strategy({ ...args, index: workersHeaderIndex });
    const workerRowTransform = strategy({ ...args, index: workerRowIndex });

    expect(workersHeaderTransform?.scaleY).toBe(1);
    expect(workerRowTransform?.scaleY).toBe(1);
    // Worker row stays directly beneath workers-header (offset 32 + 1 = 33px).
    const projectedHeaderTop = rects[workersHeaderIndex]!.top + (workersHeaderTransform?.y ?? 0);
    const projectedWorkerTop = rects[workerRowIndex]!.top + (workerRowTransform?.y ?? 0);
    expect(projectedWorkerTop - projectedHeaderTop).toBe(33);
  });
});
