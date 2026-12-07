import { describe, expect, it } from "vite-plus/test";
import { enabledNavigationTabs, sharedSlotAbsentee } from "./navigation-tab-order";
import {
  initialWorkspaceTabsState,
  workspaceTabsReducer,
  workspaceTabForNativeSlot,
  NATIVE_WORKSPACE_TAB_SLOTS,
} from "./workspace-tabs-state";

describe("navigation tab order", () => {
  it("keeps each drawer destination mapped to its own native slot as selection changes", () => {
    let state = initialWorkspaceTabsState();
    let lastSharedTab: "pullRequests" | "issues" = "pullRequests";
    for (const tab of ["pullRequests", "issues", "usage", "threads"] as const) {
      state = workspaceTabsReducer(state, { type: "select", tab });
      if (tab === "pullRequests" || tab === "issues") lastSharedTab = tab;
      const hidden = [sharedSlotAbsentee(state.selectedTab, lastSharedTab)];
      const order = enabledNavigationTabs(undefined, hidden);
      const slot = NATIVE_WORKSPACE_TAB_SLOTS[order.indexOf(state.selectedTab)];
      expect(slot).toBeDefined();
      expect(workspaceTabForNativeSlot(order, slot!)).toBe(tab);
    }
  });
});
