import { describe, expect, it, vi } from "@effect/vitest";

import {
  clearTabSplitLayout,
  getTabSplitLayout,
  reportTabSplitLayout,
  selectSplitDetail,
  shouldHideComposeTabBar,
  subscribeTabSplitLayout,
} from "./splitView.logic.ts";

describe("shouldHideComposeTabBar", () => {
  it("hides the tab bar on compact phones only when a base detail route is pushed", () => {
    expect(
      shouldHideComposeTabBar({
        platform: "ios",
        splitLayout: { isCollapsed: true, displayMode: "sidebarBesideDetail" },
        visibleBaseRouteCount: 1,
      }),
    ).toBe(false);
    expect(
      shouldHideComposeTabBar({
        platform: "ios",
        splitLayout: { isCollapsed: true, displayMode: "sidebarBesideDetail" },
        visibleBaseRouteCount: 2,
      }),
    ).toBe(true);
    expect(
      shouldHideComposeTabBar({
        platform: "android",
        splitLayout: null,
        visibleBaseRouteCount: 2,
      }),
    ).toBe(true);
  });

  it("keeps the tab bar visible in expanded split view except when iOS hides the sidebar", () => {
    expect(
      shouldHideComposeTabBar({
        platform: "ios",
        splitLayout: { isCollapsed: false, displayMode: "sidebarBesideDetail" },
        visibleBaseRouteCount: 2,
      }),
    ).toBe(false);
    expect(
      shouldHideComposeTabBar({
        platform: "ios",
        splitLayout: { isCollapsed: false, displayMode: "sidebarOverDetail" },
        visibleBaseRouteCount: 3,
      }),
    ).toBe(false);
    expect(
      shouldHideComposeTabBar({
        platform: "ios",
        splitLayout: { isCollapsed: false, displayMode: "detailOnly" },
        visibleBaseRouteCount: 2,
      }),
    ).toBe(true);
    expect(
      shouldHideComposeTabBar({
        platform: "android",
        splitLayout: { isCollapsed: false, displayMode: "detailOnly" },
        visibleBaseRouteCount: 2,
      }),
    ).toBe(false);
  });
});

describe("tab split layout registry", () => {
  it("deduplicates identical updates and notifies subscribers on layout changes", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeTabSplitLayout(listener);
    try {
      clearTabSplitLayout("Chats");
      listener.mockClear();

      reportTabSplitLayout("Chats", { isCollapsed: false, displayMode: "sidebarBesideDetail" });
      expect(listener).toHaveBeenCalledTimes(1);
      expect(getTabSplitLayout("Chats")).toEqual({
        isCollapsed: false,
        displayMode: "sidebarBesideDetail",
      });

      reportTabSplitLayout("Chats", { isCollapsed: false, displayMode: "sidebarBesideDetail" });
      expect(listener).toHaveBeenCalledTimes(1);

      reportTabSplitLayout("Chats", { isCollapsed: true, displayMode: "sidebarBesideDetail" });
      expect(listener).toHaveBeenCalledTimes(2);

      clearTabSplitLayout("Chats");
      expect(listener).toHaveBeenCalledTimes(3);
      expect(getTabSplitLayout("Chats")).toBeNull();
    } finally {
      unsubscribe();
      clearTabSplitLayout("Chats");
    }
  });
});

describe("selectSplitDetail", () => {
  it("dispatches SHOW_DETAIL from sidebar and pushes from detail or non-split contexts", () => {
    const dispatch = vi.fn();
    const push = vi.fn();
    type Routes = { Thread: { readonly id: string }; Settings: undefined };
    const nav = { dispatch, push } as unknown as Parameters<
      typeof selectSplitDetail<Routes, "Thread">
    >[0];

    selectSplitDetail<Routes, "Thread">(nav, "sidebar", "Thread", { id: "t1" });
    expect(dispatch).toHaveBeenCalledWith({
      type: "SHOW_DETAIL",
      payload: { name: "Thread", params: { id: "t1" } },
    });
    expect(push).not.toHaveBeenCalled();

    dispatch.mockClear();
    selectSplitDetail<Routes, "Thread">(nav, "detail", "Thread", { id: "t2" });
    expect(dispatch).not.toHaveBeenCalled();
    expect(push).toHaveBeenCalledWith("Thread", { id: "t2" });

    push.mockClear();
    selectSplitDetail<Routes, "Settings">(nav, null, "Settings", undefined);
    expect(push).toHaveBeenCalledWith("Settings", undefined);
  });
});
