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
import {
  canDropSidebarThreadInActive,
  isWorkerSidebarThread,
  resolveWorkersShelfDefaultEnabled,
  WORKERS_SHELF_DEFAULT_ENABLED,
  WORKERS_SHELF_EXPANDED_KEY,
} from "./workersShelf";

const threadItem = (key: string, section: SidebarSection): SidebarListItem => ({
  kind: "thread",
  key,
  section,
});
const marker = (name: SidebarListMarker): SidebarListItem => ({ kind: "marker", marker: name });

describe("workersShelf domain predicate", () => {
  it("enables Workers shelf by default in production/development and disables it in test mode (#559)", () => {
    expect(resolveWorkersShelfDefaultEnabled("production")).toBe(true);
    expect(resolveWorkersShelfDefaultEnabled("development")).toBe(true);
    expect(resolveWorkersShelfDefaultEnabled("test")).toBe(false);
    expect(WORKERS_SHELF_DEFAULT_ENABLED).toBe(false);
  });

  it("rejects Active drop eligibility for non-Chat threads only when workersShelfEnabled is true (#555)", () => {
    const base = makeThreadFixture();
    const chatThread = { ...base, source: { ...base.source, tags: [CHAT_THREAD_TAG] } };
    const nonChatThread = { ...base, source: { ...base.source, tags: [] } };

    expect(canDropSidebarThreadInActive(chatThread, true)).toBe(true);
    expect(canDropSidebarThreadInActive(nonChatThread, true)).toBe(false);
    expect(canDropSidebarThreadInActive(nonChatThread, false)).toBe(true);
  });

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

  it("rejects Active drop targets, drop plans, and sorting previews for non-Chat pinned/settled/snoozed threads (#555, UX 1A)", () => {
    const withSnoozed: readonly SidebarListItem[] = [
      marker("pinned-header"),
      threadItem("p-worker", "pinned"),
      marker("pinned-divider"),
      threadItem("a1", "active"),
      marker("workers-header"),
      threadItem("w1", "workers"),
      marker("snoozed-header"),
      threadItem("z-worker", "snoozed"),
      marker("settled-header"),
      threadItem("s-worker", "settled"),
    ];

    for (const key of ["p-worker", "z-worker", "s-worker"] as const) {
      expect(
        resolveSidebarDropTarget(withSnoozed, key, "a1", { canDropInActive: false }),
      ).toBeNull();
      expect(
        planSidebarThreadDrop({
          activeKey: key,
          activeSection: key === "p-worker" ? "pinned" : key === "z-worker" ? "snoozed" : "settled",
          target: { section: "active", pinnedOrder: [], activeOrder: [key, "a1"] },
          pinnedOrder: ["p-worker"],
          pinnedKeysById: new Map([["p-worker", "a0"]]),
          activeOrder: ["a1"],
          activeKeysById: new Map(),
          canDropInActive: false,
        }),
      ).toEqual({ kind: "none" });
    }

    // Non-Chat threads can still move between Pinned and Settled.
    expect(
      resolveSidebarDropTarget(withSnoozed, "p-worker", "s-worker", { canDropInActive: false })
        ?.section,
    ).toBe("settled");
    expect(
      resolveSidebarDropTarget(withSnoozed, "s-worker", "p-worker", { canDropInActive: false })
        ?.section,
    ).toBe("pinned");
    expect(
      resolveSidebarDropTarget(withSnoozed, "z-worker", "p-worker", { canDropInActive: false })
        ?.section,
    ).toBe("pinned");

    // Sorting strategy produces stationary transforms when a non-Chat thread hovers over Active.
    let top = 100;
    const rects = withSnoozed.map((item) => {
      const height =
        item.kind === "thread"
          ? item.section === "pinned" || item.section === "active"
            ? 82
            : 36
          : item.marker === "pinned-header" || item.marker === "pinned-divider"
            ? 0
            : 32;
      const rect = { top, height, bottom: top + height, left: 0, right: 260, width: 260 };
      top += height + 1;
      return rect;
    });
    const strategy = createSidebarSortingStrategy({
      items: withSnoozed,
      settledOrder: ["s-worker"],
      settledExpanded: true,
      boundaryLabelHeight: 24,
      canDropInActive: (key) => !key.endsWith("-worker"),
    });
    const pIndex = withSnoozed.findIndex((item) => sidebarListItemId(item) === "p-worker");
    const aIndex = withSnoozed.findIndex((item) => sidebarListItemId(item) === "a1");
    const aTransform = strategy({
      activeIndex: pIndex,
      overIndex: aIndex,
      activeNodeRect: rects[pIndex]!,
      rects,
      index: aIndex,
    });
    expect(aTransform).toEqual({ x: 0, y: 0, scaleX: 1, scaleY: 1 });
  });

  it("preserves workers-header and anchors bottom shelf space during drag sorting projection (#560)", () => {
    const shelfItems: readonly SidebarListItem[] = [
      marker("pinned-header"),
      threadItem("p1", "pinned"),
      marker("pinned-divider"),
      threadItem("a1", "active"),
      threadItem("a2", "active"),
      marker("workers-header"),
      threadItem("w1", "workers"),
      marker("settled-header"),
      threadItem("s1", "settled"),
    ];
    let top = 100;
    const rects = shelfItems.map((item) => {
      const height =
        item.kind === "thread"
          ? item.section === "pinned" || item.section === "active"
            ? 82
            : 36
          : item.marker === "pinned-header" || item.marker === "pinned-divider"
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
      items: shelfItems,
      settledOrder: ["a1", "s1"],
      settledExpanded: true,
      boundaryLabelHeight: 24,
    });
    const activeIndex = shelfItems.findIndex((item) => sidebarListItemId(item) === "a1");
    const overIndex = shelfItems.findIndex((item) => sidebarListItemId(item) === "a2");
    const args = {
      activeIndex,
      overIndex,
      activeNodeRect: rects[activeIndex]!,
      rects,
      index: 0,
    } satisfies Parameters<SortingStrategy>[0];

    const workersHeaderIndex = shelfItems.findIndex(
      (item) => item.kind === "marker" && item.marker === "workers-header",
    );
    const workerRowIndex = shelfItems.findIndex((item) => sidebarListItemId(item) === "w1");
    const workersHeaderTransform = strategy({ ...args, index: workersHeaderIndex });
    const workerRowTransform = strategy({ ...args, index: workerRowIndex });

    expect(workersHeaderTransform?.scaleY).toBe(1);
    expect(workerRowTransform?.scaleY).toBe(1);
    // Worker header stays anchored at its exact bottom-shelf top coordinate (no drift, y === 0).
    const projectedHeaderTop = rects[workersHeaderIndex]!.top + (workersHeaderTransform?.y ?? 0);
    const projectedWorkerTop = rects[workerRowIndex]!.top + (workerRowTransform?.y ?? 0);
    expect(workersHeaderTransform?.y).toBe(0);
    expect(projectedHeaderTop).toBe(rects[workersHeaderIndex]!.top);
    expect(projectedWorkerTop - projectedHeaderTop).toBe(33);

    // When an Active card is dragged to Settled, shelfSpace expands to keep workers-header bottom-anchored.
    const settledHeaderIndex = shelfItems.findIndex(
      (item) => item.kind === "marker" && item.marker === "settled-header",
    );
    const settleArgs = {
      activeIndex,
      overIndex: settledHeaderIndex,
      activeNodeRect: rects[activeIndex]!,
      rects,
      index: workersHeaderIndex,
    } satisfies Parameters<SortingStrategy>[0];
    const settleHeaderTransform = strategy(settleArgs);
    const projectedSettleHeaderTop =
      rects[workersHeaderIndex]!.top + (settleHeaderTransform?.y ?? 0);
    // Settled grows by one 36px slim row (+1px gap), so the bottom-anchored block rises by 37px.
    expect(projectedSettleHeaderTop).toBe(rects[workersHeaderIndex]!.top - 37);
  });
});
