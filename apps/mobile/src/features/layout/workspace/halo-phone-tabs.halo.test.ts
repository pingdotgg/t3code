import { describe, expect, it } from "vite-plus/test";

import { enabledNavigationTabs, sharedSlotAbsentee } from "./navigation-tab-order";
import { haloDockSelection } from "./halo-phone-tabs";
import {
  NATIVE_WORKSPACE_TAB_SLOTS,
  initialWorkspaceTabsState,
  resolveWorkspaceTabOrder,
  workspaceTabForNativeSlot,
  workspaceTabsReducer,
  workspaceUsesColumns,
} from "./workspace-tabs-state";

describe("Halo iPhone tabs", () => {
  it("gives every tab a native slot, with pull requests and issues sharing one", () => {
    const order = resolveWorkspaceTabOrder(undefined, true);
    let state = initialWorkspaceTabsState();
    let lastShared: "pullRequests" | "issues" = "pullRequests";
    for (const tab of ["workspace", "pullRequests", "issues", "usage", "threads"] as const) {
      state = workspaceTabsReducer(state, { type: "select", tab });
      if (tab === "pullRequests" || tab === "issues") lastShared = tab;
      const enabled = enabledNavigationTabs(order, [sharedSlotAbsentee(tab, lastShared)]);
      expect(enabled).toHaveLength(4);
      const slot = NATIVE_WORKSPACE_TAB_SLOTS[enabled.indexOf(state.selectedTab)];
      expect(workspaceTabForNativeSlot(enabled, slot!)).toBe(tab);
    }
  });

  it("keeps Workspace highlighted for the pages it opens", () => {
    expect(haloDockSelection("threads", false)).toBe("threads");
    expect(haloDockSelection("usage", false)).toBe("usage");
    expect(haloDockSelection("workspace", false)).toBe("workspace");
    expect(haloDockSelection("pullRequests", false)).toBe("workspace");
    expect(haloDockSelection("issues", false)).toBe("workspace");
    expect(haloDockSelection("threads", true)).toBe("settings");
  });

  it("lays the Workspace page out as one page", () => {
    expect(workspaceUsesColumns("workspace")).toBe(false);
  });

  it("leaves other devices on upstream's order", () => {
    expect(resolveWorkspaceTabOrder(undefined)).not.toContain("workspace");
  });
});
