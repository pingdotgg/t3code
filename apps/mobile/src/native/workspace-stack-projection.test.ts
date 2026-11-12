import * as NodeModule from "node:module";
import type { ParamListBase, StackNavigationState } from "@react-navigation/native";
import { describe, expect, it } from "vite-plus/test";

import {
  collapsedSplitTransition,
  nativeStackPopAction,
  nativeWorkspacePopAction,
  nativeWorkspacePopCount,
  projectStackPresentation,
  projectWorkspaceStack,
  partitionStackPresentations,
  reconcileStackScreens,
  type CollapsedSplitColumn,
} from "./workspace-stack-projection";

const requireNavigation = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
);
const { StackRouter } = requireNavigation("@react-navigation/routers") as {
  StackRouter: typeof import("@react-navigation/native").StackRouter;
};

const home = { key: "home", name: "Home" };
const thread = { key: "thread", name: "Thread", params: { threadId: "draft-thread" } };
const files = { key: "files", name: "ThreadFiles", params: thread.params };
const settings = { key: "settings", name: "Settings" };
const legal = { key: "legal", name: "SettingsLegal" };

function history(
  routes: StackNavigationState<ParamListBase>["routes"],
): StackNavigationState<ParamListBase> {
  return {
    key: "router",
    type: "stack",
    stale: false,
    index: routes.length - 1,
    routeNames: ["Home", "Thread", "ThreadFiles", "Settings", "SettingsLegal"],
    routes,
    preloadedRoutes: [],
  };
}

describe("workspace presentation envelope", () => {
  const isOverlay = (route: { name: string }) => route.name === "ReviewSheet";

  it("keeps card settings in the detail history and restores it after system Back closes a sheet", () => {
    const router = StackRouter({});
    const state = history([home, thread, settings]);
    const routerOptions = {
      routeNames: [...state.routeNames, "ReviewSheet", "ReviewDetails"],
      routeParamList: {},
      routeGetIdList: {},
    };
    const opened = router.getStateForAction(
      { ...state, routeNames: routerOptions.routeNames },
      { type: "PUSH", payload: { name: "ReviewSheet" } },
      routerOptions,
    );
    if (!opened || opened.stale !== false) throw new Error("Expected an opened sheet history");
    const projection = projectStackPresentation(opened, isOverlay);
    expect(projection.workspace).toEqual(state.routes);
    expect(projection.workspace.at(-1)).toBe(settings);
    expect(projection.overlays.map((route) => route.name)).toEqual(["ReviewSheet"]);
    const closed = router.getStateForAction(opened, { type: "GO_BACK" }, routerOptions);
    if (!closed || closed.stale !== false) throw new Error("Expected a restored workspace history");
    expect(projectStackPresentation(closed, isOverlay)).toEqual({
      workspace: state.routes,
      overlays: [],
    });
  });

  it("keeps pushed sheet pages above the workspace and dismisses the entire sheet group", () => {
    const sheet = { key: "review", name: "ReviewSheet" };
    const page = { key: "review-details", name: "ReviewDetails" };
    const state = history([home, thread, sheet, page]);
    expect(projectStackPresentation(state, isOverlay)).toEqual({
      workspace: [home, thread],
      overlays: [sheet, page],
    });
    const closed = StackRouter({}).getStateForAction(
      state,
      nativeWorkspacePopAction(state, sheet.key)!,
      { routeNames: state.routeNames, routeParamList: {}, routeGetIdList: {} },
    );
    if (!closed || closed.stale !== false) throw new Error("Expected a dismissed sheet history");
    expect(projectStackPresentation(closed, isOverlay)).toEqual({
      workspace: [home, thread],
      overlays: [],
    });
    expect(closed.routes[1]).toBe(thread);
  });
});

describe("workspace router projection", () => {
  it("keeps workspace flows beside Home and restores them after a modal closes", () => {
    const draft = { key: "draft", name: "Thread", params: { draft: {} } };
    const modal = { key: "connect", name: "ConnectOnboarding" };
    const routes = [home, thread, draft, legal];
    const isOverlay = (route: { name: string }) => route.name === "ConnectOnboarding";
    expect(projectWorkspaceStack(history([...routes, modal]), isOverlay)).toEqual({
      primary: home,
      detail: [thread, draft, legal],
      overlays: [modal],
    });
    expect(projectWorkspaceStack(history(routes), isOverlay)).toEqual({
      primary: home,
      detail: [thread, draft, legal],
      overlays: [],
    });
  });

  it("shows the Settings list as the primary content and its pages as the detail", () => {
    const environments = { key: "environments", name: "SettingsEnvironments" };
    expect(projectWorkspaceStack(history([home, settings, environments]), () => false)).toEqual({
      primary: home,
      detail: [environments],
      overlays: [],
    });
  });
});

describe("native workspace dismissal", () => {
  it("ignores delayed callbacks from JS removal and replacement", () => {
    expect(nativeWorkspacePopCount(history([home, thread]), files.key)).toBe(0);
    expect(
      nativeWorkspacePopCount(history([home, { ...thread, key: "replacement" }]), thread.key),
    ).toBe(0);
  });
});

describe("native card pop handoff", () => {
  const routerOptions = {
    routeNames: history([home]).routeNames,
    routeParamList: {},
    routeGetIdList: {},
  };
  it("keeps a newly opened screen when an earlier swipe dismissal arrives late", () => {
    const state = history([home, thread, files, settings]);
    const next = StackRouter({}).getStateForAction(
      state,
      nativeStackPopAction(state, files.key)!,
      routerOptions,
    );
    expect(next?.routes).toEqual([home, thread, settings]);
    expect(next?.index).toBe(2);
    if (!next || next.stale !== false) throw new Error("Expected a rehydrated router history");
    expect(nativeStackPopAction(next, files.key)).toBeNull();
  });
  it("leaves history intact when a swipe is cancelled or its source is already gone", () => {
    const state = history([home, thread, files]);
    expect(nativeStackPopAction(state, files.key, files.key)).toBeNull();
    expect(nativeStackPopAction(state, files.key, settings.key)).toBeNull();
    expect(nativeStackPopAction(state, home.key)).toBeNull();
    expect(nativeStackPopAction({ ...state, index: 1 }, files.key)).toBeNull();
  });
});

describe("collapsed split Back", () => {
  const routerOptions = {
    routeNames: history([home]).routeNames,
    routeParamList: {},
    routeGetIdList: {},
  };
  type Appearance = "willAppear" | "didAppear" | "willDisappear" | "didDisappear";
  // UIKit's appearance callbacks for one collapsed transition, against the router at each step.
  function replay(
    steps: ReadonlyArray<readonly [Appearance, string, StackNavigationState<ParamListBase>]>,
  ) {
    let column: CollapsedSplitColumn = { visible: "secondary", leaving: null };
    let pop: ReturnType<typeof nativeStackPopAction> = null;
    for (const [type, key, state] of steps) {
      const transition = collapsedSplitTransition(column, { type, key }, state, home.key);
      column = transition.column;
      pop ??= transition.pop;
    }
    return { visible: column.visible, pop };
  }

  it("returns the router to the list so the next selection opens a new detail", () => {
    const state = history([home, thread]);
    const back = replay([
      ["willDisappear", thread.key, state],
      ["willAppear", home.key, state],
      ["didAppear", home.key, state],
    ]);
    expect(back.visible).toBe("primary");
    const router = StackRouter({});
    const listed = router.getStateForAction(state, back.pop!, routerOptions);
    expect(listed?.routes).toEqual([home]);
    if (!listed || listed.stale !== false) throw new Error("Expected a rehydrated router history");
    const select = {
      type: "NAVIGATE",
      payload: { name: "Thread", params: { threadId: "next" } },
    } as const;
    expect(router.getStateForAction(listed, select, routerOptions)?.routes[1]?.key).not.toBe(
      thread.key,
    );
    // Left on the hidden detail, the selection would only rename it and never show the column.
    expect(router.getStateForAction(state, select, routerOptions)?.routes[1]?.key).toBe(thread.key);
  });

  it("keeps the detail when it appears again before the list finishes appearing", () => {
    const state = history([home, thread]);
    const cancelledSwipe = replay([
      ["willDisappear", thread.key, state],
      ["willAppear", home.key, state],
      ["willAppear", thread.key, state],
      ["didAppear", thread.key, state],
    ]);
    expect(cancelledSwipe).toEqual({ visible: "secondary", pop: null });
    expect(
      replay([
        ["willDisappear", thread.key, state],
        ["willAppear", thread.key, state],
        ["didAppear", home.key, state],
      ]).pop,
    ).toBeNull();
  });

  it("does not mistake JS navigation or a cold link for native Back", () => {
    const pushed = history([home, thread, files]);
    expect(
      replay([
        ["willDisappear", thread.key, pushed],
        ["didAppear", files.key, pushed],
      ]),
    ).toEqual({ visible: "secondary", pop: null });
    const presented = history([home, thread, settings]);
    expect(
      replay([
        ["willDisappear", thread.key, presented],
        ["didAppear", home.key, presented],
      ]).pop,
    ).toBeNull();
    const popped = history([home]);
    expect(
      replay([
        ["willDisappear", thread.key, popped],
        ["didAppear", home.key, popped],
      ]).pop,
    ).toBeNull();
    // A linked thread whose list appears first still needs its detail column shown.
    expect(replay([["didAppear", home.key, history([home, thread])]])).toEqual({
      visible: "primary",
      pop: null,
    });
  });
});

describe("v5 stack handoff", () => {
  it("releases a completed native pop when the router acknowledges it", () => {
    const completed = new Set([files.key]);
    expect(reconcileStackScreens([home, thread, files], [home, thread, files], completed)).toEqual([
      home,
      thread,
      files,
    ]);
    expect(reconcileStackScreens([home, thread, files], [home, thread], completed)).toEqual([
      home,
      thread,
    ]);
  });
  it("retains removed native screens through a pop followed immediately by a push", () => {
    const popped = reconcileStackScreens([home, thread, files], [home, thread]);
    const next = { ...files, key: "new-files" };
    const screens = reconcileStackScreens(popped, [home, thread, next]);
    expect(screens.map((route) => route.key)).toEqual(["home", "thread", "files", "new-files"]);
    expect(screens.filter((route) => [home, thread, next].includes(route))).toEqual([
      home,
      thread,
      next,
    ]);
    expect(screens[2]).toBe(files);
  });
  it("updates params without retaining duplicate copies of the same screen", () => {
    const updated = { ...thread, params: { threadId: "another-thread" } };
    expect(reconcileStackScreens([home, thread], [home, updated])).toEqual([home, updated]);
  });
  it("keeps card pushes inside the modal they belong to", () => {
    const secondModal = { ...settings, key: "another-settings" };
    expect(
      partitionStackPresentations(
        [home, thread, settings, legal, secondModal],
        (route) => route.name === "Settings",
      ),
    ).toEqual([[home, thread], [settings, legal], [secondModal]]);
  });
});

it.each(["git:working-tree", "git:branch-range", "turn:1"])(
  "native Back from a %s file returns to the same Git overview",
  (sectionId) => {
    const overview = { key: "git-overview", name: "ThreadReview", params: thread.params };
    const state = {
      ...history([home, thread, overview]),
      routeNames: ["Home", "Thread", "ThreadReview", "ThreadReviewFile"],
    };
    const options = { routeNames: state.routeNames, routeParamList: {}, routeGetIdList: {} };
    const router = StackRouter({});
    const opened = router.getStateForAction(
      state,
      {
        type: "PUSH",
        payload: {
          name: "ThreadReviewFile",
          params: { ...thread.params, reviewSectionId: sectionId, reviewFilePath: "src/file.ts" },
        },
      },
      options,
    );
    if (!opened || opened.stale !== false) throw new Error("Expected an opened file screen");
    expect(opened.routes.at(-1)?.name).toBe("ThreadReviewFile");
    const back = router.getStateForAction(
      opened,
      nativeStackPopAction(opened, opened.routes.at(-1)!.key, overview.key)!,
      options,
    );
    expect(back?.routes).toEqual([home, thread, overview]);
    expect(back?.routes.at(-1)).toBe(overview);
  },
);
