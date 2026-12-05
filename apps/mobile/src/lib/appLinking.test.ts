import * as NodeModule from "node:module";
import { describe, expect, it } from "vite-plus/test";

import type { NavigationState } from "@react-navigation/native";
import {
  FILE_PATH_LINK_PARAM,
  findLinkedRoute,
  findStackRoute,
  restoreDraftLinkState,
  rootLinkResetAction,
  shouldHandleAppLink,
  updateLinkedRoute,
} from "./appLinking";

const requireFromNative = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
);
const { getStateFromPath } = requireFromNative("@react-navigation/core") as {
  readonly getStateFromPath: typeof import("@react-navigation/native").getStateFromPath;
};
const { StackRouter } = NodeModule.createRequire(
  requireFromNative.resolve("@react-navigation/core/package.json"),
)("@react-navigation/routers") as {
  readonly StackRouter: typeof import("@react-navigation/native").StackRouter;
};

describe("shouldHandleAppLink", () => {
  it.each(["t3code://"])("ignores scheme-only URL %s", (url) => {
    expect(shouldHandleAppLink(url, true)).toBe(false);
  });

  it.each(["t3code://threads/env-1/thread-1", "t3code://pair?pairingUrl=x"])(
    "handles path-bearing URL %s",
    (url) => {
      expect(shouldHandleAppLink(url, true)).toBe(true);
    },
  );

  it.each(["t3code://expo-sharing/anything"])("ignores lifecycle URL %s", (url) => {
    expect(shouldHandleAppLink(url, true)).toBe(false);
  });
});

describe("file deep links", () => {
  const { getStateFromPath } = NodeModule.createRequire(
    NodeModule.createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
  )("@react-navigation/core") as {
    readonly getStateFromPath: typeof import("@react-navigation/native").getStateFromPath;
  };
  const screens = {
    ThreadFiles: "threads/:environmentId/:threadId/files",
    ThreadFile: `threads/:environmentId/:threadId/files/${FILE_PATH_LINK_PARAM}`,
    NotFound: "*",
  };

  it.each(["packages/expo-development-client.ts"])("opens the file %s", (path) => {
    expect(getStateFromPath(`threads/env-1/thread-1/files/${path}`, { screens })?.routes).toEqual([
      expect.objectContaining({
        name: "ThreadFile",
        params: {
          environmentId: "env-1",
          threadId: "thread-1",
          path: decodeURIComponent(path),
        },
      }),
    ]);
  });
});

describe("cloud-only deep links", () => {
  it.each(["t3code://connect-onboarding"])("ignores %s without cloud config", (url) => {
    expect(shouldHandleAppLink(url, false)).toBe(false);
    expect(shouldHandleAppLink(url, true)).toBe(true);
  });

  it.each(["t3code://settings"])("still handles %s without cloud config", (url) => {
    expect(shouldHandleAppLink(url, false)).toBe(true);
  });
});

describe("draft deep links", () => {
  it("opens the old draft URL on the thread screen with its draft identity", () => {
    const draft = { projectId: "project-1", environmentId: "env-1", draftId: "draft-1" };
    expect(
      restoreDraftLinkState(
        { routes: [{ name: "Home" }, { name: "Thread", params: draft }] },
        "/new/draft?draftId=draft-1",
      ),
    ).toEqual({
      index: 1,
      routes: [{ name: "Home" }, { name: "Thread", params: { draft } }],
    });
  });

  it.each([["environment", "NewTaskEnvironment"]])(
    "restores a draft beneath its %s screen",
    (path, name) => {
      const params = { environmentId: "env-1", projectId: "project-1" };
      const target = { name, params };
      expect(
        restoreDraftLinkState({ routes: [{ name: "Home" }, target] }, `/new/draft/${path}`),
      ).toEqual({
        index: 2,
        routes: [{ name: "Home" }, { name: "Thread", params: { draft: params } }, target],
      });
    },
  );

  it.each(["/new/draft"])("drops the checkout a %s link names", (path) => {
    const project = { environmentId: "env-1", projectId: "project-1" };
    const linked = { ...project, branch: "other", worktreePath: "/elsewhere" };
    const name = path === "/new/draft" ? "Thread" : "NewTaskBranch";
    expect(restoreDraftLinkState({ routes: [{ name, params: linked }] }, path)?.routes[0]).toEqual({
      name: "Thread",
      params: { draft: project },
    });
  });

  it("leaves live-thread and project-selection links unchanged", () => {
    const state = { routes: [{ name: "Thread", params: { threadId: "thread-1" } }] };
    expect(restoreDraftLinkState(state, "/threads/env-1/thread-1")).toBe(state);
    expect(restoreDraftLinkState(state, "/new")).toBe(state);
    expect(restoreDraftLinkState(undefined, "/new/draft")).toBeUndefined();
  });
});

describe("nested link routes", () => {
  const settingsLink = {
    routes: [
      { name: "Home" },
      {
        name: "SettingsSheet",
        state: {
          routes: [
            { name: "Settings" },
            { name: "SettingsEnvironmentNew", params: { pairingUrl: "x", autoConnect: "1" } },
          ],
        },
      },
    ],
  };

  it("rewrites a nested route without touching the rest of the state", () => {
    const next = updateLinkedRoute(settingsLink, ["SettingsEnvironmentNew"], (route) => ({
      ...route,
      params: { pairingUrl: "x" },
    }));
    expect(findLinkedRoute(next, ["SettingsEnvironmentNew"])?.params).toEqual({ pairingUrl: "x" });
    expect(next?.routes[0]).toBe(settingsLink.routes[0]);
    expect(updateLinkedRoute(settingsLink, ["ConnectionsNew"], (route) => route)).toBe(
      settingsLink,
    );
  });
});

describe("findStackRoute", () => {
  const stack = (key: string, routes: NavigationState["routes"]) =>
    ({
      key,
      index: routes.length - 1,
      routeNames: routes.map((route) => route.name),
      routes,
      stale: false,
      type: "stack",
    }) as NavigationState;

  it("finds a nested screen with the navigator that holds it", () => {
    const root = stack("root", [
      { key: "home", name: "Home" },
      {
        key: "settings",
        name: "Settings",
        state: stack("settings-stack", [{ key: "new-task", name: "NewTaskProject" }]),
      },
    ]);
    expect(findStackRoute(root, "NewTaskProject")).toEqual({
      navigatorKey: "settings-stack",
      routeKey: "new-task",
      focused: true,
    });
  });
});

describe("rootLinkResetAction", () => {
  it("opens a draft page link sent to the running app without rebuilding the root stack", () => {
    const screens = {
      Home: "",
      Settings: "settings",
      Thread: "new/draft",
      NewTaskFiles: "new/draft/files",
    };
    const router = StackRouter({});
    const options = { routeNames: Object.keys(screens), routeParamList: {}, routeGetIdList: {} };
    const open = router.getRehydratedState(
      { index: 1, routes: [{ name: "Home" }, { name: "Settings" }] },
      options,
    );
    const path = "/new/draft/files?projectId=project-1";
    const link = restoreDraftLinkState(
      getStateFromPath(path, { initialRouteName: "Home", screens }),
      path,
    )!;
    const next = router.getStateForAction(open, rootLinkResetAction(link, open)!, options)!;

    expect(next.routes.map((route) => route.name)).toEqual(["Home", "Thread", "NewTaskFiles"]);
    expect(next.index).toBe(2);
    expect(next.key).toBe(open.key);
    expect(next.routes[0]!.key).toBe(open.routes[0]!.key);
  });
});
