import { describe, expect, it, vi } from "@effect/vitest";

import {
  clearTabSplitLayout,
  EMPTY_MOUNTED_INSPECTOR_STATE,
  FILE_INSPECTOR_MIN_VIEWPORT_WIDTH,
  getTabSplitController,
  getTabSplitLayout,
  reconcileMountedInspectorPanes,
  registerTabSplitController,
  reportTabSplitLayout,
  selectSplitDetail,
  shouldAutoRevealInspector,
  shouldHideComposeTabBar,
  subscribeTabSplitLayout,
  supportsInspectorColumn,
  type TabSplitController,
  unregisterTabSplitController,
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

describe("reconcileMountedInspectorPanes", () => {
  it("mounts zero panes and preserves state identity while never opened (compact phone / initial mount)", () => {
    const state = reconcileMountedInspectorPanes(EMPTY_MOUNTED_INSPECTOR_STATE, {
      routeKey: "Thread-1",
      activeKey: "files",
      visible: false,
      availableKeys: ["files", "git", "review"],
    });
    expect(state).toBe(EMPTY_MOUNTED_INSPECTOR_STATE);

    const noInspectorRoute = reconcileMountedInspectorPanes(EMPTY_MOUNTED_INSPECTOR_STATE, {
      routeKey: "Settings-1",
      activeKey: null,
      visible: false,
      availableKeys: [],
    });
    expect(noInspectorRoute).toBe(EMPTY_MOUNTED_INSPECTOR_STATE);
  });

  it("retains mounted panes across pane switches and close/reopen toggles for state & scroll preservation", () => {
    const openedFiles = reconcileMountedInspectorPanes(EMPTY_MOUNTED_INSPECTOR_STATE, {
      routeKey: "Thread-1",
      activeKey: "files",
      visible: true,
      availableKeys: ["files", "git", "review"],
    });
    expect(openedFiles).toEqual({ routeKey: "Thread-1", mountedKeys: ["files"] });

    const switchedToGit = reconcileMountedInspectorPanes(openedFiles, {
      routeKey: "Thread-1",
      activeKey: "git",
      visible: true,
      availableKeys: ["files", "git", "review"],
    });
    expect(switchedToGit).toEqual({ routeKey: "Thread-1", mountedKeys: ["files", "git"] });

    // Closing the inspector preserves mounted panes on the same route so reopening keeps scroll state.
    const closed = reconcileMountedInspectorPanes(switchedToGit, {
      routeKey: "Thread-1",
      activeKey: "git",
      visible: false,
      availableKeys: ["files", "git", "review"],
    });
    expect(closed).toBe(switchedToGit);

    // Pruning a pane that is no longer available removes only that pane.
    const pruned = reconcileMountedInspectorPanes(closed, {
      routeKey: "Thread-1",
      activeKey: "files",
      visible: true,
      availableKeys: ["files", "review"],
    });
    expect(pruned).toEqual({ routeKey: "Thread-1", mountedKeys: ["files"] });

    // Switching to another detail route resets mounted panes cleanly.
    const switchedRoute = reconcileMountedInspectorPanes(pruned, {
      routeKey: "Thread-2",
      activeKey: "files",
      visible: false,
      availableKeys: ["files", "git"],
    });
    expect(switchedRoute).toEqual({ routeKey: "Thread-2", mountedKeys: [] });
  });
});

describe("shouldAutoRevealInspector", () => {
  it("auto-reveals once per (routeKey, revealKey) only when expanded", () => {
    const revealed = new Map<string, string>();
    expect(
      shouldAutoRevealInspector({
        isCollapsed: true,
        routeKey: "Review-1",
        revealKey: "env:thread-1",
        revealedByRoute: revealed,
      }),
    ).toBe(false);

    expect(
      shouldAutoRevealInspector({
        isCollapsed: false,
        routeKey: "Review-1",
        revealKey: "env:thread-1",
        revealedByRoute: revealed,
      }),
    ).toBe(true);

    revealed.set("Review-1", "env:thread-1");
    expect(
      shouldAutoRevealInspector({
        isCollapsed: false,
        routeKey: "Review-1",
        revealKey: "env:thread-1",
        revealedByRoute: revealed,
      }),
    ).toBe(false);

    expect(
      shouldAutoRevealInspector({
        isCollapsed: false,
        routeKey: "Review-1",
        revealKey: "env:thread-2",
        revealedByRoute: revealed,
      }),
    ).toBe(true);
  });
});

describe("tab split controller registry", () => {
  it("registers, looks up, and unregisters controllers safely", () => {
    const controller: TabSplitController = {
      isCollapsed: () => false,
      displayMode: () => "sidebarBesideDetail",
      showSidebar: vi.fn(),
      hideSidebar: vi.fn(),
      hasInspector: () => true,
      isInspectorVisible: () => false,
      showInspector: vi.fn(),
      hideInspector: vi.fn(),
      toggleInspector: vi.fn(),
    };
    const other: TabSplitController = { ...controller, toggleInspector: vi.fn() };
    try {
      registerTabSplitController("Chats", controller);
      expect(getTabSplitController("Chats")).toBe(controller);

      // Unregistering a non-matching controller does not clobber the active one.
      unregisterTabSplitController("Chats", other);
      expect(getTabSplitController("Chats")).toBe(controller);

      unregisterTabSplitController("Chats", controller);
      expect(getTabSplitController("Chats")).toBeNull();
    } finally {
      clearTabSplitLayout("Chats");
    }
  });
});

describe("supportsInspectorColumn", () => {
  it("docks inspector column only when expanded and at least 820pt wide", () => {
    // Collapsed (iPhone, Duo folded) always uses sheet presentation.
    expect(
      supportsInspectorColumn({ isCollapsed: true, containerWidth: 900, fallback: true }),
    ).toBe(false);
    // Duo unfolded portrait (~725pt) is expanded but below 820pt -> bottom sheet.
    expect(
      supportsInspectorColumn({ isCollapsed: false, containerWidth: 725, fallback: false }),
    ).toBe(false);
    // Duo unfolded landscape (~960pt) and iPad Pro portrait (834pt) -> 3rd split column.
    expect(
      supportsInspectorColumn({
        isCollapsed: false,
        containerWidth: FILE_INSPECTOR_MIN_VIEWPORT_WIDTH,
        fallback: false,
      }),
    ).toBe(true);
    expect(
      supportsInspectorColumn({ isCollapsed: false, containerWidth: 960, fallback: false }),
    ).toBe(true);
    // Before first layout frame (width 0), uses posture fallback.
    expect(
      supportsInspectorColumn({ isCollapsed: false, containerWidth: 0, fallback: false }),
    ).toBe(false);
    expect(supportsInspectorColumn({ isCollapsed: false, containerWidth: 0, fallback: true })).toBe(
      true,
    );
  });
});
