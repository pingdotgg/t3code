import * as NodeModule from "node:module";
import { describe, expect, it, vi } from "vite-plus/test";

import type { NavigationState } from "@react-navigation/native";
import { FILE_PATH_LINK_PARAM, findLinkedRoute, findStackRoute, restoreDraftLinkState, shouldHandleAppLink, takeCachedAndroidNotificationPath, updateLinkedRoute, consumeInitialAppURL } from "./appLinking";

describe("shouldHandleAppLink", () => {
  it.each(["t2code://", "t2code:///", "t2code-dev://", "t2code-preview://"])(
    "ignores scheme-only URL %s",
    (url) => {
      expect(shouldHandleAppLink(url, true)).toBe(false);
    },
  );

  it.each([
    "t3code://threads/env-1/thread-1",
    "t3code-dev://threads/env-1/thread-1/files/packages/expo-development-client.ts",
    "t3code://pair?pairingUrl=x",
    "t3code-dev://settings/usage?tab=limits",
    "https://app.t2.codes/threads/env/thread?prompt=Fix%20expo-development-client%20and%20t3code://expo-sharing",
    "t2code://threads/env-1/thread-1",
    "t2code://pair?pairingUrl=x",
    "t2code-dev://settings/usage?tab=limits",
  ])("handles path-bearing URL %s", (url) => {
    expect(shouldHandleAppLink(url, true)).toBe(true);
  });
  it.each(["t2code://expo-sharing/anything"])("ignores lifecycle URL %s", (url) => {
    expect(shouldHandleAppLink(url, true)).toBe(false);
  });

  it.each(["t2code://expo-development-client/?url=x", "t2code://expo-sharing/anything"])(
    "ignores lifecycle URL %s",
    (url) => {
      expect(shouldHandleAppLink(url, true)).toBe(false);
    },
  );
});
describe("consumeInitialAppURL", () => {
  it("clears a handled Android launch URL once consumed so a later reload does not reopen it", async () => {
    let activityUrl: string | null = "t2code://threads/env-1/settled-thread";
    const clearInitialURL = vi.fn();
    const consumeNativeLaunchIntent = vi.fn(async () => {
      if (activityUrl === null) return false;
      activityUrl = null;
      return true;
    });
    const read = () =>
      consumeInitialAppURL({
        getInitialURL: async () => activityUrl,
        clearInitialURL,
        consumeNativeLaunchIntent,
        cloudConfigured: true,
        isAndroid: true,
      });

    await expect(read()).resolves.toBe("t2code://threads/env-1/settled-thread");
    expect(clearInitialURL).toHaveBeenCalledTimes(1);
    expect(consumeNativeLaunchIntent).toHaveBeenCalledTimes(1);

    await expect(read()).resolves.toBeNull();
    expect(clearInitialURL).toHaveBeenCalledTimes(1);
    expect(consumeNativeLaunchIntent).toHaveBeenCalledTimes(1);
  });

  it("leaves non-Android, dev-client, and expo-sharing launch URLs untouched", async () => {
    const clearInitialURL = vi.fn();
    const consumeNativeLaunchIntent = vi.fn(async () => true);

    await expect(
      consumeInitialAppURL({
        getInitialURL: async () =>
          "t2code-dev://expo-development-client/?url=http%3A%2F%2F127.0.0.1",
        clearInitialURL,
        consumeNativeLaunchIntent,
        cloudConfigured: true,
        isAndroid: true,
      }),
    ).resolves.toBe("t2code-dev://expo-development-client/?url=http%3A%2F%2F127.0.0.1");

    await expect(
      consumeInitialAppURL({
        getInitialURL: async () => "t2code://expo-sharing/anything",
        clearInitialURL,
        consumeNativeLaunchIntent,
        cloudConfigured: true,
        isAndroid: true,
      }),
    ).resolves.toBe("t2code://expo-sharing/anything");

    await expect(
      consumeInitialAppURL({
        getInitialURL: async () => "t2code://threads/env-1/thread-1",
        clearInitialURL,
        consumeNativeLaunchIntent,
        cloudConfigured: true,
        isAndroid: false,
      }),
    ).resolves.toBe("t2code://threads/env-1/thread-1");

    expect(clearInitialURL).not.toHaveBeenCalled();
    expect(consumeNativeLaunchIntent).not.toHaveBeenCalled();
  });

  it("still returns a valid cold-start link when cleanup hooks throw", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const clearInitialURL = vi.fn(() => {
      throw new Error("clear failed");
    });
    const consumeNativeLaunchIntent = vi.fn(async () => {
      throw new Error("native consume failed");
    });

    try {
      await expect(
        consumeInitialAppURL({
          getInitialURL: async () => "t2code://threads/env-1/thread-1",
          clearInitialURL,
          consumeNativeLaunchIntent,
          cloudConfigured: true,
          isAndroid: true,
        }),
      ).resolves.toBe("t2code://threads/env-1/thread-1");

      expect(clearInitialURL).toHaveBeenCalledTimes(1);
      expect(consumeNativeLaunchIntent).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("takeCachedAndroidNotificationPath", () => {
  function cachedLinking(url: string | null) {
    const linking = {
      url,
      getLinkingURL: () => linking.url,
      clearInitialURL: vi.fn(() => {
        linking.url = null;
      }),
    };
    return linking;
  }

  it("opens a notification tap that arrived before navigation was ready, once", () => {
    const linking = cachedLinking("t3code-preview://threads/env-1/thread-1");

    expect(takeCachedAndroidNotificationPath(linking)).toBe("/threads/env-1/thread-1");
    expect(takeCachedAndroidNotificationPath(linking)).toBeUndefined();
    expect(linking.clearInitialURL).toHaveBeenCalledTimes(1);
  });

  it("leaves other cached links and a newer cached tap alone", () => {
    const other = cachedLinking("t3code://pair?pairingUrl=x");
    expect(takeCachedAndroidNotificationPath(other)).toBeUndefined();

    const newer = cachedLinking("t3code://threads/env-1/thread-2");
    expect(
      takeCachedAndroidNotificationPath(newer, "t3code://threads/env-1/thread-1"),
    ).toBeUndefined();
    expect(other.clearInitialURL).not.toHaveBeenCalled();
    expect(newer.clearInitialURL).not.toHaveBeenCalled();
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

  it.each(["package.json", "packages/expo-development-client.ts", "a%20b/c.ts"])(
    "opens the file %s",
    (path) => {
      expect(getStateFromPath(`threads/env-1/thread-1/files/${path}`, { screens })?.routes).toEqual(
        [
          expect.objectContaining({
            name: "ThreadFile",
            params: {
              environmentId: "env-1",
              threadId: "thread-1",
              path: decodeURIComponent(path),
            },
          }),
        ],
      );
    },
  );
});

describe("cloud-only deep links", () => {
  it.each([
    "t2code://connect-onboarding",
    "t3code-dev://connect-onboarding/?source=x",
    "t2code://settings/waitlist",
    "t2code://settings/auth",
    "exp://192.168.1.2:8081/--/settings/auth",
  ])("ignores %s without cloud config", (url) => {
    expect(shouldHandleAppLink(url, false)).toBe(false);
    expect(shouldHandleAppLink(url, true)).toBe(true);
  });

  it.each([
    "t2code://settings",
    "t2code://settings/authors",
    "t2code://pair?next=settings/auth",
    "t2code://threads/env/thread/files/scripts/connect-onboarding",
    "t2code://new/draft/files/settings/auth",
    "exp://192.168.1.2:8081/--/threads/env/thread/files/settings/waitlist",
  ])("still handles %s without cloud config", (url) => {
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

  it.each([
    ["environment", "NewTaskEnvironment"],
    ["branch", "NewTaskBranch"],
    ["repositories", "NewTaskRepositories"],
    ["files", "NewTaskFiles"],
    ["files/src/index.ts", "NewTaskFile"],
    ["attachments/attachment-1", "NewTaskAttachment"],
    ["settings", "NewTaskThreadSettings"],
  ])("restores a draft beneath its %s screen", (path, name) => {
    const params = { environmentId: "env-1", projectId: "project-1" };
    const target = { name, params };
    expect(
      restoreDraftLinkState({ routes: [{ name: "Home" }, target] }, `/new/draft/${path}`),
    ).toEqual({
      index: 2,
      routes: [{ name: "Home" }, { name: "Thread", params: { draft: params } }, target],
    });
  });

  it.each(["/new/draft", "/new/draft/branch"])("drops the checkout a %s link names", (path) => {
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

  it("finds a route the link opens inside a nested navigator", () => {
    expect(findLinkedRoute(settingsLink, ["SettingsEnvironmentNew"])?.params).toEqual({
      pairingUrl: "x",
      autoConnect: "1",
    });
    expect(findLinkedRoute(settingsLink, ["ConnectionsNew"])).toBeUndefined();
  });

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

  it("reports whether the screen is its navigator's focused route", () => {
    const covered = stack("root", [
      { key: "new-task", name: "NewTaskProject" },
      { key: "add-project", name: "AddProject" },
    ]);
    expect(findStackRoute(covered, "NewTaskProject")?.focused).toBe(false);
    expect(findStackRoute(covered, "AddProject")?.focused).toBe(true);
  });

  it("prefers the top-most screen and reports a missing one", () => {
    const root = stack("root", [
      { key: "first", name: "NewTaskProject" },
      { key: "second", name: "NewTaskProject" },
    ]);
    expect(findStackRoute(root, "NewTaskProject")?.routeKey).toBe("second");
    expect(findStackRoute(root, "Thread")).toBeUndefined();
  });
});
