import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { BotId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { createMemoryStorage } from "./lib/storage";
import { useClosedViewStore } from "./closedViewStore";
import {
  MAX_PANE_HISTORY_ENTRIES,
  MAX_TOTAL_PANES,
  MIN_PANE_RATIO,
  SPLIT_VIEW_V1_STORAGE_KEY,
  configureSplitViewPersistence,
  countSplitPanes,
  fittingColumnCount,
  fittingPaneCount,
  flattenSplitPanes,
  isSplitPaneThread,
  migrateV1SplitViewStorage,
  normalizeRatios,
  paneCurrentTarget,
  resetSplitViewStoreForTests,
  resizeRatios,
  useSplitViewStore,
  type PaneTarget,
} from "./splitViewStore";

const threadTarget = (threadId: string, environmentId = "env"): PaneTarget => ({
  kind: "thread",
  environmentId: EnvironmentId.make(environmentId),
  threadId: ThreadId.make(threadId),
});

describe("splitViewStore v2", () => {
  let memoryStorage = createMemoryStorage();

  beforeEach(() => {
    memoryStorage = createMemoryStorage();
    useClosedViewStore.setState({ entries: [] });
    resetSplitViewStoreForTests(memoryStorage);
  });

  it("opens items beside, deduplicates by target key, and enforces the 4-pane cap", () => {
    const store = useSplitViewStore.getState();
    store.syncFromRoute(threadTarget("t1"));
    store.openBeside({
      kind: "messaging-chat",
      environmentId: EnvironmentId.make("env"),
      conversationKey: "g:eng",
    });
    store.openBeside({
      kind: "bot-hub",
      scope: "local",
      environmentId: EnvironmentId.make("env"),
      botId: BotId.make("b1"),
    });
    store.openBeside({ kind: "settings", section: "general" });
    expect(countSplitPanes(useSplitViewStore.getState().columns)).toBe(MAX_TOTAL_PANES);

    // 5th openBeside does not evict or exceed 4
    store.openBeside(threadTarget("t5"));
    expect(countSplitPanes(useSplitViewStore.getState().columns)).toBe(MAX_TOTAL_PANES);

    // Deduplication focuses existing pane instead of duplicating
    const firstId = useSplitViewStore.getState().columns[0]!.panes[0]!.id;
    store.openBeside(threadTarget("t1"));
    expect(useSplitViewStore.getState().focusedPaneId).toBe(firstId);
  });

  it("supports up to 2 stacked rows per column and focusDirection traversal", () => {
    const store = useSplitViewStore.getState();
    store.syncFromRoute(threadTarget("t1"));
    store.openBeside(threadTarget("t2"), { position: "right" });
    const col1TopId = useSplitViewStore.getState().columns[1]!.panes[0]!.id;
    store.openBeside(threadTarget("t3"), { anchorPaneId: col1TopId, position: "bottom" });
    expect(useSplitViewStore.getState().columns).toHaveLength(2);
    expect(useSplitViewStore.getState().columns[1]!.panes).toHaveLength(2);

    // A 3rd row in the same column is rejected
    store.openBeside(threadTarget("t4"), { anchorPaneId: col1TopId, position: "bottom" });
    expect(useSplitViewStore.getState().columns[1]!.panes).toHaveLength(2);

    const col1BottomId = useSplitViewStore.getState().columns[1]!.panes[1]!.id;
    expect(useSplitViewStore.getState().focusedPaneId).toBe(col1BottomId);

    store.focusDirection("up");
    expect(useSplitViewStore.getState().focusedPaneId).toBe(col1TopId);

    store.focusDirection("left");
    expect(useSplitViewStore.getState().focusedPaneId).toBe(
      useSplitViewStore.getState().columns[0]!.panes[0]!.id,
    );
  });

  it("maintains bounded 50-entry per-pane back/forward history", () => {
    const store = useSplitViewStore.getState();
    store.syncFromRoute(threadTarget("t0"));
    const paneId = useSplitViewStore.getState().columns[0]!.panes[0]!.id;
    for (let i = 1; i <= 60; i += 1) {
      store.navigatePane(paneId, threadTarget(`t${i}`));
    }
    const pane = useSplitViewStore.getState().columns[0]!.panes[0]!;
    expect(pane.history).toHaveLength(MAX_PANE_HISTORY_ENTRIES);
    expect(paneCurrentTarget(pane)).toEqual(threadTarget("t60"));

    expect(store.goBack(paneId)).toBe(true);
    expect(paneCurrentTarget(useSplitViewStore.getState().columns[0]!.panes[0]!)).toEqual(
      threadTarget("t59"),
    );

    expect(store.goForward(paneId)).toBe(true);
    expect(paneCurrentTarget(useSplitViewStore.getState().columns[0]!.panes[0]!)).toEqual(
      threadTarget("t60"),
    );
  });

  it("records closed panes in closedViewStore and restores them", () => {
    const store = useSplitViewStore.getState();
    store.syncFromRoute(threadTarget("t1"));
    store.openBeside(threadTarget("t2"));
    const pane2Id = useSplitViewStore.getState().columns[1]!.panes[0]!.id;
    store.navigatePane(pane2Id, threadTarget("t3"));

    store.closePane(pane2Id);
    expect(useSplitViewStore.getState().columns).toHaveLength(1);
    const closed = useClosedViewStore.getState().entries[0];
    expect(closed?.kind).toBe("split-pane");
    if (closed?.kind === "split-pane") {
      expect(closed.history).toHaveLength(2);
      store.restoreClosedPane(closed);
    }
    expect(useSplitViewStore.getState().columns).toHaveLength(2);
    expect(flattenSplitPanes(useSplitViewStore.getState().columns)[1]?.history).toHaveLength(2);
  });

  it("migrates legacy v1 storage to v2 and keeps per-window / per-environment keys isolated", () => {
    const envId = EnvironmentId.make("env-1");
    memoryStorage.setItem(
      SPLIT_VIEW_V1_STORAGE_KEY,
      JSON.stringify({
        state: {
          paneKeys: [scopedThreadKey({ environmentId: envId, threadId: ThreadId.make("side-1") })],
          ratios: [0.65, 0.35],
        },
        version: 1,
      }),
    );

    const migrated = migrateV1SplitViewStorage({
      environmentScopeKey: "env:env-1",
      windowSlotId: "main",
      primaryTarget: threadTarget("main-1", "env-1"),
    });
    expect(migrated).toBe(true);
    expect(memoryStorage.getItem(SPLIT_VIEW_V1_STORAGE_KEY)).not.toBeNull();

    configureSplitViewPersistence({ environmentScopeKey: "env:env-1", windowSlotId: "main" });
    expect(useSplitViewStore.getState().columns).toHaveLength(2);
    expect(useSplitViewStore.getState().columnRatios).toEqual([0.65, 0.35]);

    configureSplitViewPersistence({ environmentScopeKey: "env:env-2", windowSlotId: "main" });
    expect(useSplitViewStore.getState().columns).toHaveLength(0);
  });
});

describe("normalizeRatios", () => {
  it("falls back to even shares when the count does not match", () => {
    expect(normalizeRatios([0.7, 0.3], 3)).toEqual([1 / 3, 1 / 3, 1 / 3]);
  });

  it("scales stored shares to sum to one", () => {
    expect(normalizeRatios([2, 2], 2)).toEqual([0.5, 0.5]);
  });

  it("rejects non-positive shares", () => {
    expect(normalizeRatios([1, 0], 2)).toEqual([0.5, 0.5]);
  });
});

describe("resizeRatios", () => {
  it("moves share between the two columns beside the divider only", () => {
    const next = resizeRatios([0.4, 0.3, 0.3], 0, 0.1);
    expect(next[0]).toBeCloseTo(0.5);
    expect(next[1]).toBeCloseTo(0.2);
    expect(next[2]).toBeCloseTo(0.3);
  });

  it("stops at the minimum width", () => {
    const next = resizeRatios([0.5, 0.5], 0, 0.9);
    expect(next[1]).toBeCloseTo(MIN_PANE_RATIO);
    expect(next[0]).toBeCloseTo(1 - MIN_PANE_RATIO);
  });

  it("ignores a divider that does not exist", () => {
    expect(resizeRatios([0.5, 0.5], 1, 0.1)).toEqual([0.5, 0.5]);
  });
});

describe("isSplitPaneThread", () => {
  it("keeps side chats and subagents out of panes", () => {
    expect(isSplitPaneThread({ lineage: { relationshipToParent: null } })).toBe(true);
    expect(isSplitPaneThread({ lineage: { relationshipToParent: "fork" } })).toBe(true);
    expect(isSplitPaneThread({ lineage: { relationshipToParent: "subagent" } })).toBe(false);
    expect(isSplitPaneThread({ lineage: { relationshipToParent: null, sideChat: true } })).toBe(
      false,
    );
  });
});

describe("fittingColumnCount & fittingPaneCount", () => {
  it("clamps columns to >= 340px and reserves 760px when a Code right panel is open", () => {
    expect(fittingColumnCount(null, 4, false)).toBe(4);
    expect(fittingColumnCount(1400, 4, false)).toBe(4);
    expect(fittingColumnCount(1000, 4, false)).toBe(2);
    expect(fittingColumnCount(1100, 3, true)).toBe(2);
    expect(fittingColumnCount(900, 3, true)).toBe(1);
    expect(fittingPaneCount(1184, true, 2)).toBe(1);
  });
});
