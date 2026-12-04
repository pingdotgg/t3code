import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  equalPaneRatios,
  MAX_SPLIT_PANES,
  MIN_SPLIT_PANE_RATIO,
  normalizePaneRatios,
  resizeAdjacentPaneRatios,
  SPLIT_VIEW_STORAGE_KEY,
  useSplitViewStore,
} from "./splitViewStore";

const envId = "env-1" as EnvironmentId;
const refOf = (id: string) => scopeThreadRef(envId, id as ThreadId);

describe("splitViewStore", () => {
  beforeEach(() => {
    if (typeof window !== "undefined") {
      window.localStorage.removeItem(SPLIT_VIEW_STORAGE_KEY);
    }
    useSplitViewStore.setState({ panes: [], focusedPaneKey: null, ratios: [] });
  });

  it("opens, focuses, and toggles split panes without duplicating primary or existing panes", () => {
    const primary = refOf("thread-main");
    const second = refOf("thread-2");

    useSplitViewStore.getState().openSplitPane(primary, primary);
    expect(useSplitViewStore.getState().panes).toEqual([]);
    expect(useSplitViewStore.getState().focusedPaneKey).toBeNull();

    useSplitViewStore.getState().openSplitPane(second, primary);
    expect(useSplitViewStore.getState().panes).toEqual([second]);
    expect(useSplitViewStore.getState().focusedPaneKey).toBe(scopedThreadKey(second));
    expect(useSplitViewStore.getState().ratios).toEqual([0.5, 0.5]);

    useSplitViewStore.getState().focusPane(null);
    useSplitViewStore.getState().openSplitPane(second, primary);
    expect(useSplitViewStore.getState().panes).toEqual([second]);
    expect(useSplitViewStore.getState().focusedPaneKey).toBe(scopedThreadKey(second));

    useSplitViewStore.getState().toggleSplitPane(second, primary);
    expect(useSplitViewStore.getState().panes).toEqual([]);
    expect(useSplitViewStore.getState().focusedPaneKey).toBeNull();
    expect(useSplitViewStore.getState().ratios).toEqual([]);
  });

  it("caps extra panes at MAX_SPLIT_PANES by replacing the last slot", () => {
    const primary = refOf("thread-0");
    for (let i = 1; i <= MAX_SPLIT_PANES + 1; i += 1) {
      useSplitViewStore.getState().openSplitPane(refOf(`thread-${i}`), primary);
    }
    const panes = useSplitViewStore.getState().panes;
    expect(panes).toHaveLength(MAX_SPLIT_PANES);
    expect(panes.at(-1)?.threadId).toBe(`thread-${MAX_SPLIT_PANES + 1}`);
  });

  it("swaps promoted pane with the previous primary pane", () => {
    const primary = refOf("thread-a");
    const second = refOf("thread-b");
    useSplitViewStore.getState().openSplitPane(second, primary);
    useSplitViewStore.getState().promoteSplitPane(second, primary);

    expect(useSplitViewStore.getState().panes).toEqual([primary]);
    expect(useSplitViewStore.getState().focusedPaneKey).toBeNull();
  });

  it("normalizes and resizes adjacent pane ratios within min bounds", () => {
    expect(equalPaneRatios(1)).toEqual([]);
    expect(equalPaneRatios(2)).toEqual([0.5, 0.5]);

    const normalized = normalizePaneRatios([2, 6], 2);
    expect(normalized[0]).toBeCloseTo(0.25, 5);
    expect(normalized[1]).toBeCloseTo(0.75, 5);

    const resized = resizeAdjacentPaneRatios([0.5, 0.5], 0, 0.45);
    expect(resized[0]).toBeCloseTo(1 - MIN_SPLIT_PANE_RATIO, 5);
    expect(resized[1]).toBeCloseTo(MIN_SPLIT_PANE_RATIO, 5);
  });
});
